import { AdminAuditAction } from "../platform-admin/audit-actions.constant";
import { fakeCatchupDb } from "../testing/fake-catchup-db";
import { fakeStripeCatchup } from "../testing/fake-stripe-catchup";
import { CARD, DEC_9, noticeFacts, noticeHarness } from "../testing/payment-notice-harness";
import { CatchupCheckoutService } from "./catchup-checkout.service";
import { CatchupClaimService } from "./catchup-claim.service";
import {
  PAYMENT_NOTICE_REMINDER_LEAD_MS,
  type PaymentNotice,
  noticeClaim,
  noticeDeadlineDay,
  noticeStage,
  paymentNoticeEmail,
} from "./payment-due-notice";
import { PaymentDueService } from "./payment-due.service";
import { formatChargeDate } from "../../../web/lib/payment-due";

/**
 * AUTOPAY-1 PR-N1: the email's figures come from the banner's own planner read. The December case: $99 a month, the
 * owner's billing start Dec 1 (written 11-30), October and November paid; on Dec 9 December is due, the card starts
 * on A = Jan 1 12:00Z and the terms hold to D = A - 72 h = Dec 29 12:00Z.
 */
const month = (m: number, id: string, status = "PAID") => ({
  id,
  tenantId: "t1",
  status,
  number: `RF-${m}`,
  periodStart: new Date(Date.UTC(2026, m, 1, 12)),
  periodEnd: new Date(Date.UTC(2026, m + 1, 1, 12)),
  periodKey: `k-${id}`,
});

async function realPaymentDue(
  o: { monthly?: number; invoices?: any[]; billingStart?: string } = {},
) {
  const monthly = o.monthly ?? 99;
  const db = fakeCatchupDb({
    subs: [{ tenantId: "t1", planKey: "GROWTH" }],
    invoices: o.invoices ?? [month(9, "oct"), month(10, "nov")],
  });
  const prisma: any = {
    ...db.prisma,
    tenantAddon: { findMany: jest.fn(async () => []) },
    tenantConfig: { findUnique: jest.fn(async () => ({ timezone: "America/Chicago" })) },
    tenant: {
      findUnique: jest.fn(async () => ({
        id: "t1",
        slug: "qa-acme",
        status: "ACTIVE",
        class: "PRODUCTION",
        deletedAt: null,
      })),
    },
  };
  // the owner's typed-back billing start (Tier A)
  await prisma.auditLog.create({
    data: {
      id: "m1",
      tenantId: "t1",
      entityType: "tenant",
      action: AdminAuditAction.TENANT_BILLING_START_OVERRIDE,
      createdAt: new Date("2026-11-30T01:00:00Z"),
      meta: { billingStart: o.billingStart ?? "2026-12-01T12:00:00.000Z" },
    },
  });
  const stripe = fakeStripeCatchup() as any;
  const pricing: any = {
    scheduledPrice: jest.fn(async () => null),
    resolveTenantPricing: jest.fn(async () => ({
      planKey: "GROWTH",
      monthly,
      source: "catalog",
      currency: "usd",
    })),
    checkoutPriceData: jest.fn(async () => ({
      currency: "usd",
      unit_amount: Math.round(monthly * 100),
      recurring: { interval: "month" },
      product_data: { name: "Growth" },
    })),
  };
  const mutations: any = {
    checkoutAddonLines: jest.fn(async () => ({ lineItems: [], skus: [], invalid: [] })),
    recordInvalidCatalogAddons: jest.fn(async () => undefined),
  };
  const claim = new CatchupClaimService(prisma, stripe, { emit: jest.fn() } as any);
  const billing: any = { ensureStripeCustomer: jest.fn(async () => "cus_1") };
  const catchup = new CatchupCheckoutService(prisma, stripe, pricing, mutations, claim, billing);
  return new PaymentDueService(prisma, catchup, claim, stripe);
}

/** The html body as read: tags out (the date sits in its own <b>). */
const plain = (html: string) => html.replace(/<[^>]+>/g, "");

const email = (notice: PaymentNotice, f = noticeFacts()) =>
  paymentNoticeEmail({
    notice,
    facts: f,
    businessName: "Acme Retail",
    zone: "America/Chicago",
    billingUrl: "https://app.example.test/settings/billing",
  });

describe("PR-N1 the payment notice", () => {
  it("N1.1 due stage, 9900 cents for December 2026: the email shows $99.00, December 2026 and the hold date from the plan", async () => {
    const svc = await realPaymentDue();
    const facts = await svc.noticeFacts("t1", DEC_9);
    expect(facts).toMatchObject({
      view: { due: true, amountCents: 9900, periodLabel: "December 2026", cardBy: null },
      anchorAt: new Date("2027-01-01T12:00:00Z"),
      termsHoldUntil: new Date("2026-12-29T12:00:00Z"),
      openRfInvoiceCount: 0,
      supersededOpenCount: 0,
      supersededOpenIds: [],
      claimHeld: false,
      billingStartOverrideAt: new Date("2026-11-30T01:00:00Z"),
    });
    const h = noticeHarness({ paymentDue: svc });
    await h.cron.runAt(DEC_9);
    expect(h.sendPlatform).toHaveBeenCalledTimes(1);
    for (const body of [h.sent()[0].text, plain(h.sent()[0].html)]) {
      expect(body).toContain("$99.00");
      expect(body).toContain("December 2026");
      expect(body).toContain("before December 29, 2026");
    }
  });

  it("noticeFacts counts EVERY open RouteFlow invoice, and apart from it the ones settlement would void", async () => {
    // an OPEN invoice for a period before the billing start (Dec 1) is not one settlement supersedes
    const svc = await realPaymentDue({ invoices: [month(9, "oct", "OPEN"), month(10, "nov")] });
    const facts = await svc.noticeFacts("t1", DEC_9);
    expect(facts).toMatchObject({
      openRfInvoiceCount: 1,
      supersededOpenCount: 0,
      supersededOpenIds: [],
    });
  });

  it("an INVALID latest override written since 11-30 is not Tier A: no notice facts, 0 sends, nothing counted", async () => {
    // Dec 15 is not a 1st: validateBillingStart refuses it, the planner reads invalid_billing_start and hides the bill
    const svc = await realPaymentDue({ billingStart: "2026-12-15T12:00:00.000Z" });
    expect(await svc.noticeFacts("t1", DEC_9)).toBeNull();
    const h = noticeHarness({ paymentDue: svc });
    const run = await h.cron.runAt(DEC_9);
    expect(h.sendPlatform).not.toHaveBeenCalled();
    expect(run).toMatchObject({ sent: {}, wouldSend: {}, held: 0, failed: 0 });
  });

  it("deadline prints the hold instant's day in the tenant zone, with before (SA ruling on R-564)", () => {
    const hold = new Date("2026-12-29T12:00:00Z");
    for (const [zone, day] of [
      ["America/Chicago", "December 29, 2026"],
      ["Pacific/Kiritimati", "December 30, 2026"], // UTC+14: the hold is Dec 30 02:00 local
    ]) {
      expect(noticeDeadlineDay(hold, zone)).toBe(day);
      expect(noticeDeadlineDay(hold, zone)).toBe(formatChargeDate(hold.toISOString(), zone));
      const m = paymentNoticeEmail({
        notice: { stage: "due", reminder: false },
        facts: noticeFacts({ termsHoldUntil: hold }),
        businessName: "Acme Retail",
        zone,
        billingUrl: "https://app.example.test/settings/billing",
      });
      for (const body of [m.text, plain(m.html)]) {
        expect(body).toContain(`before ${day}`);
        expect(body).not.toMatch(/\bby\b/);
      }
    }
    expect(noticeDeadlineDay(hold, "Not/AZone")).toBe("December 29, 2026"); // UTC fallback
  });

  it("N1.7 card needed: the email shows no amount, the add-by date and the first charge date", () => {
    const m = email({ stage: "card_needed", reminder: false }, noticeFacts({ view: CARD }));
    for (const body of [m.text, plain(m.html)]) {
      expect(body).not.toMatch(/\$\d/);
      expect(body).toContain("Add your card before");
      expect(body).toContain("before December 29, 2026");
      expect(body).toContain("January 1, 2027");
    }
  });

  it("N1.10 the reminder goes once, 72 h before the hold date, and not after it", async () => {
    const f = noticeFacts();
    const at = (ms: number) => new Date(+f.termsHoldUntil - ms);
    expect(noticeStage(f, at(PAYMENT_NOTICE_REMINDER_LEAD_MS + 1))).toEqual({
      stage: "due",
      reminder: false,
    });
    expect(noticeStage(f, at(PAYMENT_NOTICE_REMINDER_LEAD_MS))).toEqual({
      stage: "due",
      reminder: true,
    });
    expect(noticeStage(f, at(1))).toEqual({ stage: "due", reminder: true });
    expect(noticeStage(f, at(0))).toBeNull();
    expect(noticeStage(f, at(-1))).toBeNull();
    expect(noticeClaim({ stage: "due", reminder: true }, f).milestone).toBe(
      "PAYMENT_NOTICE:due:reminder",
    );

    const h = noticeHarness();
    for (const hrs of [96, 71, 70, 1]) await h.cron.runAt(at(hrs * 3600_000));
    await h.cron.runAt(at(-3600_000));
    expect(h.sent().map((m) => m.subject.startsWith("Reminder"))).toEqual([false, true]);
  });

  it("R-596 F3 a first contact inside the 72 h is not worded as a reminder, but takes the reminder's claim", async () => {
    const f = noticeFacts();
    const h = noticeHarness();
    const run = await h.cron.runAt(new Date(+f.termsHoldUntil - 70 * 3600_000));
    expect(run.sent).toEqual({ "due:reminder": 1 });
    expect(h.sent()[0].subject).toMatch(/^Your payment is due/);
    expect([...h.claims]).toEqual([
      `t1|PAYMENT_NOTICE:due:reminder|${noticeClaim({ stage: "due", reminder: true }, f).key}`,
    ]);
    await h.cron.runAt(new Date(+f.termsHoldUntil - 3600_000));
    expect(h.sendPlatform).toHaveBeenCalledTimes(1);
  });

  it("N1.11 the button is the web base + /settings/billing?from=payment-notice, never a stripe.com URL", async () => {
    const before = process.env.WEB_URL;
    process.env.WEB_URL = "https://app.example.test/";
    try {
      const h = noticeHarness();
      await h.cron.runAt(DEC_9);
      const [m] = h.sent();
      expect(m.text).toContain("https://app.example.test/settings/billing");
      expect(m.html).toContain(
        'href="https://app.example.test/settings/billing?from=payment-notice"',
      );
      for (const body of [m.text, m.html]) expect(body.toLowerCase()).not.toContain("stripe.com");
    } finally {
      if (before === undefined) delete process.env.WEB_URL;
      else process.env.WEB_URL = before;
    }
  });
});
