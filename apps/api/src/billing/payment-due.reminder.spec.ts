import { fakeCatchupDb } from "../testing/fake-catchup-db";
import { fakeStripeCatchup } from "../testing/fake-stripe-catchup";
import { CatchupCheckoutService } from "./catchup-checkout.service";
import { CatchupClaimService } from "./catchup-claim.service";
import { PaymentDueService } from "./payment-due.service";

/**
 * PR-N (card autopay, owner rule: the tenant hears about the catch-up from RouteFlow itself, nobody sends links by
 * hand): `PaymentDueService.reminder(tenantId, now)` is what the due email says, read through the REAL planner, the
 * REAL service and the REAL claim (only the database and Stripe are stand-ins), so the email and the in-app banner can
 * never quote different terms.
 *
 * The December case: October and November are paid, so on Dec 9 the December stub is due now, the card starts billing on
 * A = Jan 1 12:00Z, and the quoted terms hold until D = A - 72 h = Dec 29 12:00Z. That D is the "by Dec 29" the email
 * states. Past D the planner moves A to Feb 1 and the catch-up becomes two months: a new deadline, so a new email.
 */
const DEC_9 = new Date("2026-12-09T10:00:00Z");
const DEC_1 = "2026-12-01T12:00:00.000Z";
/** D for A = Jan 1 12:00Z: the last instant December-only terms hold. */
const DEC_29 = "2026-12-29T12:00:00.000Z";
const JAN_1 = "2027-01-01T12:00:00.000Z";
const JAN_29 = "2027-01-29T12:00:00.000Z";
const AFTER_D = new Date("2026-12-29T12:00:01Z");

/** Catch-up starts at go-live (Oct 1): a paid November after an unpaid October is `paid_after_gap`, so October is paid. */
const OCT_PAID = {
  id: "inv_oct",
  tenantId: "t1",
  status: "PAID",
  number: "RF-1",
  periodStart: new Date("2026-10-01T12:00:00Z"),
  periodEnd: new Date("2026-11-01T12:00:00Z"),
  periodKey: "k-oct",
};
const NOV_PAID = {
  ...OCT_PAID,
  id: "inv_nov",
  number: "RF-2",
  periodStart: new Date("2026-11-01T12:00:00Z"),
  periodEnd: new Date("2026-12-01T12:00:00Z"),
  periodKey: "k-nov",
};
const DEC_PAID = {
  ...NOV_PAID,
  id: "inv_dec",
  number: "RF-3",
  periodStart: new Date("2026-12-01T12:00:00Z"),
  periodEnd: new Date("2027-01-01T12:00:00Z"),
  periodKey: "k-dec",
};

function make(
  o: {
    invoices?: Record<string, unknown>[];
    tenantClass?: string;
    tenantStatus?: string;
    monthly?: number;
  } = {},
) {
  const monthly = o.monthly ?? 310;
  const db = fakeCatchupDb({
    subs: [{ tenantId: "t1", planKey: "GROWTH" }],
    invoices: o.invoices ?? [OCT_PAID, NOV_PAID],
  });
  const prisma: any = {
    ...db.prisma,
    tenantAddon: { findMany: jest.fn(async () => []) },
    tenantConfig: { findUnique: jest.fn(async () => ({ timezone: "America/Chicago" })) },
    tenant: {
      findUnique: jest.fn(async () => ({
        id: "t1",
        slug: "qa-acme",
        status: o.tenantStatus ?? "ACTIVE",
        class: o.tenantClass ?? "PRODUCTION",
        deletedAt: null,
      })),
    },
  };
  const stripe = fakeStripeCatchup();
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
      product_data: { name: "RouteFlow Growth" },
    })),
  };
  const mutations: any = {
    checkoutAddonLines: jest.fn(async () => ({ lineItems: [], skus: [], invalid: [] })),
    recordInvalidCatalogAddons: jest.fn(async () => undefined),
  };
  const claim = new CatchupClaimService(prisma, stripe as any, { emit: jest.fn() } as any);
  const billing: any = { ensureStripeCustomer: jest.fn(async () => "cus_1") };
  const catchup = new CatchupCheckoutService(
    prisma,
    stripe as any,
    pricing,
    mutations,
    claim,
    billing,
  );
  const svc = new PaymentDueService(prisma, catchup, claim, stripe as any);
  return { svc, stripe };
}

/** The method this PR adds. Typed loosely so the red is a behavior failure, not a compile error. */
const reminder = (svc: PaymentDueService, now: Date) =>
  (svc as unknown as { reminder: (t: string, n: Date) => Promise<unknown> }).reminder("t1", now);

describe("PR-N: PaymentDueService.reminder — the December case (October and November paid)", () => {
  it("today's banner read agrees: the December stub is due now (sanity, green before this PR)", async () => {
    const { svc } = make();
    const v = await svc.get("t1", DEC_9);
    expect(v).toMatchObject({ due: true, amountCents: 31000, periodStart: DEC_1 });
  });

  it("today's banner read past D: two months are due (sanity, green before this PR)", async () => {
    const { svc } = make();
    expect(await svc.get("t1", AFTER_D)).toMatchObject({
      due: true,
      amountCents: 62000,
      periodStart: DEC_1,
    });
  });

  it("today's banner read with December paid: card needed by D (sanity, green before this PR)", async () => {
    const { svc } = make({ invoices: [OCT_PAID, NOV_PAID, DEC_PAID] });
    expect(await svc.get("t1", DEC_9)).toMatchObject({
      due: false,
      cardNeeded: true,
      cardBy: DEC_29,
      chargeStartsOn: JAN_1,
    });
  });

  it("REG-PRN-1 pay: the amount, the period and the pay-by instant D = Dec 29 12:00Z", async () => {
    const { svc } = make();
    const banner = await svc.get("t1", DEC_9);
    expect(await reminder(svc, DEC_9)).toEqual({
      kind: "pay",
      amountCents: banner.amountCents,
      periodLabel: banner.periodLabel,
      periodStart: DEC_1,
      pastDue: banner.pastDue,
      payBy: DEC_29,
    });
  });

  it("REG-PRN-2 past D the catch-up becomes two months: a larger amount and a new pay-by (a new email)", async () => {
    const { svc } = make();
    const r = (await reminder(svc, AFTER_D)) as Record<string, unknown>;
    expect(r).toMatchObject({ kind: "pay", periodStart: DEC_1, payBy: JAN_29 });
    expect(r.amountCents).toBe(62000);
  });

  it("REG-PRN-3 never reads Stripe and never opens a session (an email is not a payment)", async () => {
    const { svc, stripe } = make();
    await reminder(svc, DEC_9);
    const opened = Object.values(stripe as Record<string, unknown>).filter(
      (f): f is jest.Mock => typeof f === "function" && "mock" in (f as object),
    );
    for (const f of opened) expect(f).not.toHaveBeenCalled();
  });
});

describe("PR-N: PaymentDueService.reminder — card needed (December already paid)", () => {
  it("REG-PRN-4 card: add the card by D = Dec 29 12:00Z; the first charge is A = Jan 1 12:00Z", async () => {
    const { svc } = make({ invoices: [OCT_PAID, NOV_PAID, DEC_PAID] });
    expect(await reminder(svc, DEC_9)).toEqual({
      kind: "card",
      cardBy: DEC_29,
      chargeStartsOn: JAN_1,
    });
  });
});

describe("PR-N: PaymentDueService.reminder — nothing to say", () => {
  it.each(["TEST", "DEMO", "INTERNAL"])(
    "REG-PRN-5 a %s tenant gets no reminder (only PRODUCTION tenants are billed)",
    async (tenantClass) => {
      const { svc } = make({ tenantClass });
      expect(await reminder(svc, DEC_9)).toBeNull();
    },
  );

  it("REG-PRN-6 a tenant that is not ACTIVE gets no reminder", async () => {
    const { svc } = make({ tenantStatus: "TRIAL" });
    expect(await reminder(svc, DEC_9)).toBeNull();
  });
});
