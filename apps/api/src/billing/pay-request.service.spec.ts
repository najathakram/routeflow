import { BillingNotificationService } from "./billing-notification.service";
import { PayRequestService } from "./pay-request.service";

/**
 * W-2917: Ask to Pay, from the press to the mail. Real: the service, the sender and the mail. The claim's race and the
 * opening of Pay now are proven against Postgres in pay-request.db.spec.ts.
 */
const ELIGIBLE = {
  eligible: true,
  reason: "trial_expired",
  firstFullChargeAt: "2027-02-01T12:00:00Z",
};

function build(
  o: {
    tenant?: object;
    sub?: object;
    selfPay?: object;
    facts?: object | null;
    admins?: { id: string; email: string; username: string; emailVerifiedAt: Date | null }[];
    refused?: string[];
    openInvoice?: string;
    total?: number;
    settled?: Date;
  } = {},
) {
  const admins = (
    o.admins ?? [
      { id: "u1", email: "owner@acme.test", username: "Jamie", emailVerifiedAt: new Date() },
    ]
  ).map((a) => ({ ...a, status: "ACTIVE" }));
  const logs: { key: string; sentAt: Date }[] = [];
  const audits: any[] = [];
  const db = {
    $queryRaw: async () => [],
    billingNotificationLog: {
      findFirst: async ({ where }: any) =>
        logs.filter((l) => !where.sentAt || l.sentAt > where.sentAt.gt).at(-1) ?? null,
      findMany: async () => [],
      create: async ({ data }: any) => void logs.push(data),
      delete: async () => void logs.pop(),
    },
    auditLog: {
      create: async ({ data }: any) => void audits.push(data),
      count: async () => 0,
      findFirst: async () =>
        o.settled ? { createdAt: o.settled, action: "TENANT_MANUAL_ACTIVATION_MARKER" } : null,
    },
    user: { findMany: async () => admins },
    userEmailVerificationToken: { count: async () => 1 }, // a sign-up link still waiting
    tenant: {
      findUnique: async () => ({
        name: "Acme Foods",
        slug: "qa-acme",
        class: "PRODUCTION",
        deletedAt: null,
        ...o.tenant,
      }),
    },
    tenantConfig: { findUnique: async () => ({ timezone: "America/Chicago" }) },
    rfInvoice: { findFirst: async () => (o.openInvoice ? { number: o.openInvoice } : null) },
    billingEvent: { findFirst: async () => ({ createdAt: new Date("2027-01-02T18:00:00Z") }) },
  };
  const prisma: any = { ...db, $transaction: async (fn: any) => fn(db) };
  const sendPlatform = jest.fn(async (m: any) => ({ delivered: !o.refused?.includes(m.to) }));
  const svc = new PayRequestService(
    prisma,
    {
      getSubscription: async () => ({
        planName: "Growth",
        status: "READ_ONLY",
        readOnlyReason: "trial_expired",
        trialEndsAt: "2027-01-05T18:00:00Z",
        ...o.sub,
        selfPay: { ...ELIGIBLE, ...o.selfPay },
      }),
    } as any,
    { noticeFacts: async () => o.facts ?? null } as any,
    {
      checkoutPayNowLines: async () => ({
        monthly: 149,
        total: o.total ?? 149,
        lines: [{ name: "Growth", quantity: 1, monthly: 149 }],
      }),
    } as any,
    { resolveTenantPricing: async () => ({ source: "override" }) } as any,
    new BillingNotificationService(prisma, { sendPlatform } as any),
  );
  return { svc, sendPlatform, logs, audits, mails: () => sendPlatform.mock.calls.map(([m]) => m) };
}
const TWO = [
  { id: "u1", email: "owner@acme.test", username: "Jamie", emailVerifiedAt: new Date() },
  { id: "u2", email: "second@acme.test", username: "Sam", emailVerifiedAt: null },
];

describe("Ask to Pay", () => {
  const env = { ...process.env };
  beforeEach(() => {
    process.env.WEB_URL = "https://app.example.test";
    delete process.env.PLATFORM_BILLING_REPLY_TO;
  });
  afterEach(() => {
    process.env = { ...env };
  });

  it("mails every active admin RouteFlow's own billing address, an unconfirmed one too, and says so before Send", async () => {
    const h = build({ admins: TWO });
    expect((await h.svc.view("t1")).to).toEqual([
      { email: "owner@acme.test", name: "Jamie", confirmed: true },
      { email: "second@acme.test", name: "Sam", confirmed: false },
    ]);
    expect(await h.svc.ask("t1", "staff-1", { note: "Thanks <b>all</b>" })).toEqual({
      alreadySentAt: null,
      sent: ["owner@acme.test", "second@acme.test"],
      notSent: [],
    });
    const [mail] = h.mails();
    expect(mail.subject).toBe("$149.00 for your RouteFlow plan");
    expect(mail.text).toContain(
      "RouteFlow is asking Acme Foods to pay for the Growth plan: $149.00 a month.",
    );
    expect(mail.text).toContain("https://app.example.test/settings/billing?workspace=qa-acme");
    expect(mail.html).toContain("Thanks &lt;b&gt;all&lt;/b&gt;");
    expect(mail.html + mail.text).not.toMatch(/stripe/i);
    expect(mail.text).not.toContain("today");
    expect(mail.text).not.toContain("Reply to this email");
    expect(h.audits).toEqual([
      expect.objectContaining({ userId: "staff-1", action: "TENANT_PAY_REQUESTED" }),
    ]);
  });

  it("offers a reply only when billing mail has a reply address", async () => {
    process.env.PLATFORM_BILLING_REPLY_TO = "billing@routeflow.test";
    const h = build();
    await h.svc.ask("t1", "staff-1");
    expect(h.mails()[0]).toMatchObject({ replyTo: "billing@routeflow.test" });
    expect(h.mails()[0].text).toContain("Paying another way? Reply to this email.");
  });

  it("a second press within 10 minutes sends nothing and says when the first went out", async () => {
    const h = build();
    await h.svc.ask("t1", "staff-1");
    const again = await h.svc.ask("t1", "staff-1");
    expect(again).toEqual({ alreadySentAt: h.logs[0].sentAt, sent: [], notSent: [] });
    expect(h.sendPlatform).toHaveBeenCalledTimes(1);
    expect(h.audits).toHaveLength(1);
  });

  it("a mail nobody accepted is not shown as asked, and can be tried again at once", async () => {
    const h = build({ refused: ["owner@acme.test"] });
    expect(await h.svc.ask("t1", "staff-1")).toMatchObject({
      sent: [],
      notSent: ["owner@acme.test"],
    });
    expect((await h.svc.view("t1")).asked).toBeNull();
    await h.svc.ask("t1", "staff-1");
    expect(h.sendPlatform).toHaveBeenCalledTimes(2);
  });

  it("one of two refused: it is asked, and the answer names who got nothing", async () => {
    const h = build({ admins: TWO, refused: ["second@acme.test"] });
    expect(await h.svc.ask("t1", "staff-1")).toMatchObject({
      sent: ["owner@acme.test"],
      notSent: ["second@acme.test"],
    });
    expect((await h.svc.view("t1")).asked).toMatchObject({ open: true, settledAt: null });
  });

  const DAYS_LEFT = { status: "TRIAL", readOnlyReason: null };
  it.each([
    [
      "trial with days left, a card can be added now",
      { sub: DAYS_LEFT, selfPay: { reason: "trial_active" } },
      "They can add a card now. Nothing is charged today. First charge February 1, 2027.",
      "Add your card now. Nothing is charged today. First charge February 1, 2027.",
    ],
    [
      "trial with days left, the first month is taken when the card is added",
      {
        sub: DAYS_LEFT,
        selfPay: { reason: "trial_active", chargesToday: 100, chargesTodayFor: "January 2027" },
      },
      "They can add a card now. $100.00 for January 2027 is charged today. Next charge February 1, 2027.",
      "Add your card now. $100.00 for January 2027 is charged the day you add it. Next charge February 1, 2027.",
    ],
    [
      "trial ended",
      {},
      "The card is charged today for the days until February 1, 2027, then $149.00 on the 1st of each month.",
      "Your card is charged the day you pay, for the days until the next 1st, then $149.00 on the 1st of each month.",
    ],
    [
      "active, no card, no payment",
      { sub: { status: "ACTIVE" }, selfPay: { eligible: false, reason: "active_no_card" } },
      "No recorded payment found. The card is charged today for the days until February 1, 2027, then $149.00 on the 1st of each month.",
      "Your card is charged the day you pay",
    ],
    [
      "paid by hand until a date",
      {
        selfPay: { eligible: false, reason: "external_payment" },
        facts: { view: { due: false, cardNeeded: true, chargeStartsOn: "2027-04-01T12:00:00Z" } },
      },
      "Nothing is charged today. First charge April 1, 2027.",
      "First charge April 1, 2027.",
    ],
    [
      "paid by hand, an amount is due",
      {
        selfPay: { eligible: false, reason: "external_payment" },
        facts: { view: { due: true, amountCents: 14900, periodLabel: "January 2027" } },
      },
      "The card is charged today: $149.00 for January 2027.",
      "$149.00 for January 2027 is charged the day you pay.",
    ],
  ])("says when the card is charged, sheet and mail alike: %s", async (_name, o, sheet, mail) => {
    const h = build(o);
    expect(await h.svc.view("t1")).toMatchObject({ charge: sheet, blocked: null });
    await h.svc.ask("t1", "staff-1");
    expect(h.mails()[0].text).toContain(mail);
  });

  it.each([
    ["a test business", { tenant: { class: "TEST" } }, "isn't a live business"],
    [
      "locked by an admin",
      { selfPay: { eligible: false, reason: "not_reinstatable" } },
      "Change its status first",
    ],
    ["no price", { total: 0 }, "Set a price first"],
    [
      "trial with days left while no card can be added yet",
      { sub: DAYS_LEFT, selfPay: { eligible: false, reason: "trial_active" } },
      "Not ready yet. They can't add a card during the trial. Ask from January 5, 2027.",
    ],
    [
      "that trial with no price: the price can be set ahead",
      { sub: DAYS_LEFT, total: 0, selfPay: { eligible: false, reason: "trial_active" } },
      "Set a price first",
    ],
    [
      "no price, a payment recorded by hand",
      { total: 0, selfPay: { eligible: false, reason: "external_payment" } },
      "Set a price first",
    ],
    ["nobody to send to", { admins: [] }, "No active admin has an email address"],
    [
      "an open RouteFlow invoice",
      { openInvoice: "RF-7", selfPay: { eligible: false, reason: "active_no_card" } },
      "They pay invoice RF-7",
    ],
    [
      "already paying by card",
      { selfPay: { eligible: false, reason: "live_subscription" } },
      "already pay by card",
    ],
  ])("%s: says why and sends nothing", async (_name, o, why) => {
    const h = build(o);
    expect((await h.svc.view("t1")).blocked).toContain(why);
    await expect(h.svc.ask("t1", "staff-1")).rejects.toMatchObject({
      response: { code: "PAY_REQUEST_NOT_POSSIBLE", message: expect.stringContaining(why) },
    });
    expect(h.sendPlatform).not.toHaveBeenCalled();
    expect(h.logs).toHaveLength(0);
  });

  it("a business that canceled its own trial is asked only on a second look", async () => {
    const h = build({ sub: { readOnlyReason: "trial_cancelled" } });
    expect((await h.svc.view("t1")).canceled).toBe(
      "Acme Foods canceled its trial on January 2, 2027.",
    );
    await expect(h.svc.ask("t1", "staff-1")).rejects.toMatchObject({ status: 409 });
    expect((await h.svc.ask("t1", "staff-1", { anyway: true })).sent).toHaveLength(1);
  });

  it("a payment after the request closes it; a failed card fixed since closes it too", async () => {
    const paid = new Date("2027-01-09T00:00:00Z");
    const h = build({ settled: paid });
    await h.svc.ask("t1", "staff-1");
    expect((await h.svc.view("t1")).asked).toMatchObject({
      open: false,
      settledAt: paid,
      settledBy: "payment",
    });

    const failed = { eligible: false, reason: "live_subscription" };
    const sub = { pastDueInvoiceId: "in_1" as string | null, openInvoiceAmount: 149 };
    const card = build({ sub, selfPay: failed });
    await card.svc.ask("t1", "staff-1");
    expect((await card.svc.view("t1")).asked).toMatchObject({ open: true });
    sub.pastDueInvoiceId = null;
    expect((await card.svc.view("t1")).asked).toMatchObject({ open: false, settledAt: null });
  });
});
