import { webBaseUrl } from "../config/web-base-url";
import { fakeCatchupDb } from "../testing/fake-catchup-db";
import { fakeStripeCatchup } from "../testing/fake-stripe-catchup";
import { DEC_9, noticeFacts, noticeHarness } from "../testing/payment-notice-harness";
import { CatchupCheckoutService } from "./catchup-checkout.service";
import { CatchupClaimService } from "./catchup-claim.service";
import {
  PAYMENT_NOTICE_REMINDER_LEAD_MS,
  type PaymentNoticeStage,
  noticeClaim,
  noticeStage,
  paymentNoticeEmail,
} from "./payment-due-notice";
import { PaymentDueService } from "./payment-due.service";

/**
 * AUTOPAY-1 PR-N1: the email's figures come from the banner's own planner read. The December case: October and November
 * paid, $99 a month; on Dec 9 December is due, the card starts on A = Jan 1 12:00Z and the terms hold to D = A - 72 h.
 */
const month = (m: number, id: string) => ({
  id,
  tenantId: "t1",
  status: "PAID",
  number: `RF-${m}`,
  periodStart: new Date(Date.UTC(2026, m, 1, 12)),
  periodEnd: new Date(Date.UTC(2026, m + 1, 1, 12)),
  periodKey: `k-${id}`,
});

function realPaymentDue(monthly = 99) {
  const db = fakeCatchupDb({
    subs: [{ tenantId: "t1", planKey: "GROWTH" }],
    invoices: [month(9, "oct"), month(10, "nov")],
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
  const stripe = fakeStripeCatchup() as any;
  const pricing: any = {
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
  return { svc: new PaymentDueService(prisma, catchup, claim, stripe), prisma };
}

const email = (stage: PaymentNoticeStage, f = noticeFacts()) =>
  paymentNoticeEmail({
    stage,
    facts: f,
    businessName: "Acme Retail",
    timeZone: "America/Chicago",
    billingUrl: "https://app.example.test/settings/billing",
  });

describe("PR-N1 the payment notice", () => {
  it("N1.1 due stage, 9900 cents for December 2026: the email shows $99.00, December 2026 and the hold date from the plan", async () => {
    const { svc, prisma } = realPaymentDue();
    const facts = await svc.noticeFacts("t1", DEC_9);
    expect(facts).toEqual({
      kind: "due",
      amountCents: 9900,
      periodLabel: "December 2026",
      anchorAt: new Date("2027-01-01T12:00:00Z"),
      holdUntil: new Date("2026-12-29T12:00:00Z"),
      sessionOpen: false,
    });
    const h = noticeHarness({ paymentDue: svc, base: prisma });
    await h.cron.runAt(DEC_9);
    expect(h.sendPlatform).toHaveBeenCalledTimes(1);
    for (const body of [h.sent()[0].text, h.sent()[0].html]) {
      expect(body).toContain("$99.00");
      expect(body).toContain("December 2026");
      expect(body).toContain("Dec 29, 2026");
    }
  });

  it("N1.7 card needed: the email shows no amount, the add-by date and the first charge date", () => {
    const m = email(
      "card_needed",
      noticeFacts({ kind: "card_needed", amountCents: 0, periodLabel: null }),
    );
    for (const body of [m.text, m.html]) {
      expect(body).not.toMatch(/\$\d/);
      expect(body).toContain("Add your card by");
      expect(body).toContain("Dec 29, 2026");
      expect(body).toContain("Jan 1, 2027");
    }
  });

  it("N1.10 the reminder goes once, 72 h before the hold date, and not after it", async () => {
    const f = noticeFacts();
    const at = (ms: number) => new Date(+f.holdUntil - ms);
    expect(noticeStage(f, at(PAYMENT_NOTICE_REMINDER_LEAD_MS + 1))).toBe("due");
    expect(noticeStage(f, at(PAYMENT_NOTICE_REMINDER_LEAD_MS))).toBe("due_reminder");
    expect(noticeStage(f, at(1))).toBe("due_reminder");
    expect(noticeStage(f, at(0))).toBeNull();
    expect(noticeStage(f, at(-1))).toBeNull();
    expect(noticeClaim("due", f).milestone).not.toBe(noticeClaim("due_reminder", f).milestone);

    const h = noticeHarness();
    for (const ms of [96, 71, 70, 1].map((hrs) => hrs * 3600_000)) await h.cron.runAt(at(ms));
    await h.cron.runAt(at(-3600_000));
    expect(h.sent().map((m) => m.subject.startsWith("Reminder"))).toEqual([false, true]);
  });

  it("N1.11 the button is the web base + /settings/billing, never a stripe.com URL", async () => {
    const h = noticeHarness();
    await h.cron.runAt(DEC_9);
    const [m] = h.sent();
    const url = `${webBaseUrl()}/settings/billing`;
    expect(m.text).toContain(url);
    expect(m.html).toContain(`href="${url}"`);
    for (const body of [m.text, m.html]) expect(body.toLowerCase()).not.toContain("stripe.com");
  });
});
