import type { SelfPayReason } from "@routeflow/types";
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
    offer?: object;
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
        firstChargeAt: new Date("2027-02-01T12:00:00Z"),
        ...o.offer,
      }),
    } as any,
    { resolveTenantPricing: async () => ({ source: "override" }) } as any,
    new BillingNotificationService(prisma, { sendPlatform } as any),
    { invalidate: () => undefined } as any,
  );
  return { svc, sendPlatform, logs, audits, mails: () => sendPlatform.mock.calls.map(([m]) => m) };
}
const TWO = [
  { id: "u1", email: "owner@acme.test", username: "Jamie", emailVerifiedAt: new Date() },
  { id: "u2", email: "second@acme.test", username: "Sam", emailVerifiedAt: null },
];

describe("Ask to Pay", () => {
  const env = { ...process.env };
  const at = (iso: string) =>
    jest.useFakeTimers({
      now: new Date(iso),
      doNotFake: ["nextTick", "setImmediate", "setTimeout"],
    });
  beforeEach(() => {
    at("2026-12-26T15:00:00Z");
    process.env.WEB_URL = "https://app.example.test";
    delete process.env.PLATFORM_BILLING_REPLY_TO;
  });
  afterEach(() => {
    jest.useRealTimers();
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

  it("a new price goes out at once; the same price again does not", async () => {
    const o = { total: 149 };
    const h = build(o);
    await h.svc.ask("t1", "staff-1");
    o.total = 100;
    expect(await h.svc.ask("t1", "staff-1")).toMatchObject({ alreadySentAt: null });
    expect(h.mails().map((m) => m.subject)).toEqual([
      "$149.00 for your RouteFlow plan",
      "$100.00 for your RouteFlow plan",
    ]);
    expect((await h.svc.ask("t1", "staff-1")).alreadySentAt).not.toBeNull();
    expect(h.sendPlatform).toHaveBeenCalledTimes(2);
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
      "trial with days left, over long before its first charge",
      { sub: DAYS_LEFT, selfPay: { reason: "trial_active" } },
      "The email says: “Add your card by January 4 and nothing is charged that day. Your first charge is $149.00 on February 1.",
      "Add your card by January 4 and nothing is charged that day. Your first charge is $149.00 on February 1. Add it later, and your card is charged on the day you add it, for the days until the next 1st.",
    ],
    [
      "that trial's last day",
      {
        sub: { ...DAYS_LEFT, trialEndsAt: "2026-12-26T21:00:00Z" },
        selfPay: { reason: "trial_active" },
      },
      "The email says: “Add your card while your trial runs and nothing is charged that day.",
      "Your first charge is $149.00 on February 1. After your trial, your card is charged on the day you add it",
    ],
    [
      "trial ended",
      { offer: { firstChargeAt: new Date("2027-01-01T12:00:00Z") } },
      "The card is charged about $28.24 today for the days until January 1, 2027, then $149.00 on the 1st of each month.",
      "Your card is charged the day you pay, for the days until the next 1st, then $149.00 on the 1st of each month.",
    ],
    [
      "active, no card, no payment",
      {
        sub: { status: "ACTIVE" },
        selfPay: { eligible: false, reason: "active_no_card" },
        offer: { firstChargeAt: new Date("2027-01-01T12:00:00Z") },
      },
      "No recorded payment found. The card is charged about $28.24 today for the days until January 1, 2027, then $149.00 on the 1st of each month.",
      "Your card is charged the day you pay",
    ],
    [
      "paid by hand until a date",
      {
        selfPay: { eligible: false, reason: "external_payment" },
        facts: { view: { due: false, cardNeeded: true, chargeStartsOn: "2027-04-01T12:00:00Z" } },
      },
      "The email says: “Add your card by March 28 and nothing is charged that day.",
      "Your first charge is $149.00 on April 1. Add it later, and April is charged on the day you add your card.",
    ],
    [
      "paid by hand for a year: the date carries its year",
      {
        selfPay: { eligible: false, reason: "external_payment" },
        facts: { view: { due: false, cardNeeded: true, chargeStartsOn: "2028-01-01T12:00:00Z" } },
      },
      "Add your card by December 28, 2027",
      "Your first charge is $149.00 on January 1, 2028.",
    ],
    [
      "paid by hand, an amount is due",
      {
        selfPay: { eligible: false, reason: "external_payment" },
        facts: {
          view: { due: true, amountCents: 14900, periodLabel: "January 2027" },
          termsHoldUntil: new Date("2027-01-29T12:00:00Z"),
        },
      },
      "The card is charged today: $149.00 for January 2027, then $149.00 on the 1st of each month.",
      "$149.00 for January 2027 is charged the day you pay, then $149.00 on the 1st of each month. If you pay after January 28, the next month is added.",
    ],
  ])("says when the card is charged, sheet and mail alike: %s", async (_name, o, sheet, mail) => {
    const h = build(o);
    expect(await h.svc.view("t1")).toMatchObject({
      charge: expect.stringContaining(sheet),
      blocked: null,
    });
    await h.svc.ask("t1", "staff-1");
    expect(h.mails()[0].text).toContain(mail);
  });

  it.each([
    [
      "ahead: both plans and the day",
      "2027-02-01T06:00:00Z",
      "Growth until February 1, 2027. After that, Starter",
      "RouteFlow is asking Acme Foods to pay for its plan. You're on Growth until February 1, 2027. After that, Starter at $99.00 a month.",
    ],
    [
      "in the middle of a month: the business's own day",
      "2027-01-16T03:00:00Z",
      "Growth until January 15, 2027. After that, Starter",
      "You're on Growth until January 15, 2027. After that, Starter at $99.00 a month.",
    ],
    [
      "due, not carried out yet: the new plan alone",
      "2026-12-26T06:00:00Z",
      "Starter",
      "RouteFlow is asking Acme Foods to pay for the Starter plan: $99.00 a month.",
    ],
  ])(
    "W-3091: a scheduled move %s, on the sheet, in the mail and in the record",
    async (_n, at, plan, line) => {
      const h = build({
        total: 99,
        offer: { move: { planName: "Starter", at: new Date(at), source: "catalog" } },
      });
      expect(await h.svc.view("t1")).toMatchObject({
        planName: plan,
        // W-3058: the special price is today's plan's, and stays there
        price: { monthly: 99, source: "catalog" },
      });
      await h.svc.ask("t1", "staff-1");
      expect(h.mails()[0].text).toContain(line);
      expect(JSON.stringify(h.audits)).toContain(`Ask to Pay pressed: ${plan}, $99.00 a month.`);
    },
  );

  it.each([
    ["a test business", { tenant: { class: "TEST" } }, "This is a test business"],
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
      "a trial with no end date",
      {
        sub: { ...DAYS_LEFT, trialEndsAt: null },
        selfPay: { eligible: false, reason: "trial_active" },
      },
      "Set the end date first, with Extend Trial.",
    ],
    [
      "paid by hand, and what was paid can't be measured",
      { selfPay: { eligible: false, reason: "external_payment" }, facts: null },
      "Record their last payment with its dates.",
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
    const { blocked, status, charge } = await h.svc.view("t1");
    expect(charge).toBeNull();
    expect(blocked).toContain(why);
    expect(status).not.toMatch(/null|Nothing is due/);
    await expect(h.svc.ask("t1", "staff-1")).rejects.toMatchObject({
      response: { code: "PAY_REQUEST_NOT_POSSIBLE", message: expect.stringContaining(why) },
    });
    expect(h.sendPlatform).not.toHaveBeenCalled();
    expect(h.logs).toHaveLength(0);
  });

  /** Every reason there is: a new one doesn't compile until it is here. */
  const REASONS: Record<SelfPayReason, true> = {
    trial_expired: true,
    lite_payment_due: true,
    trial_active: true,
    active_no_card: true,
    invoiced: true,
    not_self_pay_state: true,
    not_reinstatable: true,
    external_payment: true,
    live_subscription: true,
    link_pending: true,
    not_paying_row: true,
    live_payments_off: true,
    coupon_full: true,
    no_price: true,
    not_admin: true,
    support_session: true,
    unavailable: true,
  };
  it.each(Object.keys(REASONS))("the card and Send agree, word for word: %s", async (reason) => {
    const h = build({ selfPay: { eligible: false, reason } });
    const { blocked, charge } = await h.svc.view("t1");
    expect(charge === null).toBe(blocked !== null);
    if (blocked) {
      await expect(h.svc.ask("t1", "staff-1")).rejects.toMatchObject({
        response: { code: "PAY_REQUEST_NOT_POSSIBLE", message: blocked },
      });
    } else await h.svc.ask("t1", "staff-1");
    expect(h.sendPlatform).toHaveBeenCalledTimes(blocked ? 0 : 1);
  });

  it("nobody to mail during a trial: a link sent by hand still says when the card is charged", async () => {
    const h = build({ admins: [], sub: DAYS_LEFT, selfPay: { reason: "trial_active" } });
    expect((await h.svc.view("t1")).cardLater).toContain("Add your card by January 4 and nothing");
    expect((await build().svc.view("t1")).cardLater).toBeNull();
  });

  it("a trial that ended with no date on record never reads null", async () => {
    const h = build({ sub: { trialEndsAt: null } });
    expect((await h.svc.view("t1")).status).toBe("Trial ended. Not paid yet.");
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
