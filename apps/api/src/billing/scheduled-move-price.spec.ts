import { toCents } from "@routeflow/pricing";
import { PlatformAdminService } from "../platform-admin/platform-admin.service";
import { fakeCatchupDb } from "../testing/fake-catchup-db";
import { fakeStripeCatchup } from "../testing/fake-stripe-catchup";
import { fakeStripeSubscription } from "../testing/fake-stripe-subscription";
import { pinWallClock } from "../testing/pin-clock";
import { BillingService } from "./billing.service";
import { CatchupCheckoutService } from "./catchup-checkout.service";
import { CatchupClaimService } from "./catchup-claim.service";
import { PayRequestService } from "./pay-request.service";
import { PaymentDueService } from "./payment-due.service";
import { PlatformPricingService } from "./platform-pricing.service";
import { ProrationService } from "./proration.service";
import { nextBillingWindow } from "./rf-invoice/calendar-windows";
import { RfInvoiceBuilder } from "./rf-invoice/rf-invoice-builder";
import { ScheduledPriceChangeService } from "./scheduled-price-change";
import { SettingsBillingController } from "./settings-billing.controller";
import { SubscriptionMutationService } from "./subscription-mutation.service";
import { SubscriptionService } from "./subscription.service";

jest.mock("../common/db-locks", () => ({
  ...jest.requireActual("../common/db-locks"),
  withAdvisoryLock: async (_o: unknown, fn: () => Promise<unknown>) => ({
    acquired: true,
    value: await fn(),
  }),
}));

/**
 * W-3024: a scheduled move to a lower package. A month is priced at the plan and price that apply on its first day, as
 * its invoice is: a mid-month move never splits it (F). Real services; only the database and Stripe are stand-ins. Amounts are cents;
 * the usual business is on Growth $199 with a move to Starter $99.
 */
const JAN1 = "2027-01-01T12:00:00.000Z";
const FEB1 = "2027-02-01T12:00:00.000Z";
const MAR1 = "2027-03-01T12:00:00.000Z";
const APR1 = "2027-04-01T12:00:00.000Z";
const JAN15 = "2027-01-15T12:00:00.000Z";

const def = (planKey: string, name: string, monthlyPrice: number) => ({
  planKey,
  name,
  monthlyPrice,
  annualPrice: monthlyPrice * 10,
  isCustom: false,
});
const PUBLISHED = {
  id: "v1",
  definitions: [
    def("STARTER", "Starter", 99),
    def("GROWTH", "Growth", 199),
    def("SCALE", "Scale", 499),
  ],
  addonSkus: [],
};
/** A grandfathered pin from before Starter existed. */
const OLD = { id: "v0", definitions: [def("GROWTH", "Growth", 79)], addonSkus: [] };

/** A pin whose move target has no price at all. */
const NO_PRICE = {
  id: "v2",
  definitions: [
    { ...def("STARTER", "Starter", 0), monthlyPrice: null, annualPrice: null, isCustom: true },
    def("GROWTH", "Growth", 199),
  ],
  addonSkus: [],
};

interface Business {
  now: string;
  /** A move armed for this instant. */
  move?: string;
  to?: string;
  planKey?: string;
  version?: { id: string; definitions: unknown[]; addonSkus: never[] };
  trialEndsAt?: string;
  lockReason?: string;
  /** The first charge of the card a finished checkout made, as Stripe and the row report it. */
  firstCharge?: string;
  special?: number;
  /** The tenant's own package column (an old row has no plan key). */
  plan?: string;
  /** Paid by hand: [from, to]. Omitted = no payment on record. */
  paid?: [string, string];
  status?: string;
  sub?: Record<string, unknown>;
  /** The card's current base amount at Stripe. */
  stripeCents?: number;
  stripeStatus?: string;
  addon?: number;
  /** RouteFlow ended this hand payer's old card, so the ordinary checkout is open to it (W-2917). */
  cardEnded?: boolean;
  /** February's RouteFlow invoice is already issued and unpaid. */
  openFeb?: boolean;
}

function world(b: Business) {
  pinWallClock(b.now);
  const version = b.version ?? PUBLISHED;
  const db = fakeCatchupDb({
    subs: [
      {
        tenantId: "t1",
        planKey: b.planKey ?? "GROWTH",
        planVersionId: version.id,
        priceOverrideMonthly: b.special ?? null,
        priceOverrideAnnual: null,
        downgradeToPlanKey: b.move ? (b.to ?? "STARTER") : null,
        downgradeEffectiveAt: b.move ? new Date(b.move) : null,
        stripeCustomerId: "cus_1",
        tenant: { status: b.status ?? "ACTIVE", deletedAt: null, class: "PRODUCTION" },
        ...(b.firstCharge && {
          nextChargeAt: new Date(b.firstCharge),
          periodEnd: new Date(b.firstCharge),
        }),
        ...b.sub,
      },
    ],
    invoices: b.openFeb
      ? [
          {
            id: "RF-2",
            tenantId: "t1",
            status: "OPEN",
            periodStart: new Date(FEB1),
            periodEnd: new Date(MAR1),
          },
        ]
      : [],
  });
  if (b.paid) {
    const [from, to] = b.paid;
    db.audits.push({
      id: "a1",
      tenantId: "t1",
      entityType: "tenant",
      action: "TENANT_MANUAL_ACTIVATION_MARKER",
      createdAt: new Date(from),
      meta: { periodStart: from, periodEnd: to },
    });
  }
  if (b.cardEnded) {
    db.audits.push({
      id: "e1",
      tenantId: "t1",
      entityType: "card_billing_end",
      action: "CARD_BILLING_STILL_TO_END",
      entityId: "sub_old",
      createdAt: new Date(JAN1),
    });
  }
  const tenant = {
    id: "t1",
    slug: "qa-acme",
    name: "Acme",
    class: "PRODUCTION",
    status: b.status ?? "ACTIVE",
    readOnlyReason: b.lockReason ?? null,
    plan: b.plan ?? "STARTER",
    planVersionId: version.id,
    deletedAt: null,
    trialEndsAt: b.trialEndsAt ? new Date(b.trialEndsAt) : null,
  };
  const addonRows = b.addon
    ? [{ sku: "EXTRA", addonKey: "EXTRA", quantity: 1, priceSnapshot: b.addon, isComp: false }]
    : [];
  // "keep my plan" and "cancel" write the row, which the shared fake does not do
  (db.prisma.tenantSubscription as any).update = async ({ data }: any) =>
    Object.assign(db.subs[0], data);
  const findRows = db.prisma.tenantSubscription.findMany;
  (db.prisma.tenantSubscription as any).findMany = async (q: any) => {
    const due = q?.where?.downgradeEffectiveAt;
    if (!due) return findRows(q);
    return db.subs
      .filter((x) => x.stripeSubId && x.downgradeToPlanKey && x.tenant.status === "ACTIVE")
      .filter((x) => x.downgradeEffectiveAt > due.gt && x.downgradeEffectiveAt <= due.lte)
      .map((x) => ({ tenantId: x.tenantId }));
  };
  const prisma: any = {
    ...db.prisma,
    tenant: { findUnique: async () => ({ ...tenant, subscription: db.subs[0] }) },
    tenantAddon: { findMany: async () => addonRows },
    tenantConfig: { findUnique: async () => ({ timezone: "America/Chicago" }) },
    user: {
      findMany: async () => [
        {
          id: "u1",
          email: "owner@acme.test",
          username: "owner",
          status: "ACTIVE",
          emailVerifiedAt: new Date(),
        },
      ],
    },
    billingNotificationLog: { findFirst: async () => null },
    billingEvent: { findFirst: async () => null },
  };

  const card = fakeStripeSubscription(
    [
      {
        id: "si_base",
        quantity: 1,
        price: {
          id: "price_0",
          unit_amount: b.stripeCents ?? 19900,
          currency: "usd",
          product: "rf_plan_growth",
          recurring: { interval: "month" },
        },
      },
    ],
    b.stripeStatus ?? (b.cardEnded ? "canceled" : "trialing"),
  );
  if (b.firstCharge) {
    const read = card.getSubscription.getMockImplementation()!;
    const at = Date.parse(b.firstCharge) / 1000;
    card.getSubscription.mockImplementation(async () => ({
      ...(await read()),
      trial_end: at,
      current_period_end: at,
      billing_cycle_anchor: at,
    }));
  }
  const pages = fakeStripeCatchup();
  const create = pages.client.checkout.sessions.create;
  const stripe: any = {
    ...card,
    getCheckoutSession: pages.getCheckoutSession,
    expireCheckoutSession: pages.expireCheckoutSession,
    client: {
      products: card.client.products,
      checkout: {
        sessions: {
          create: async (params: any, opts?: any) => {
            const out = await create(params, opts);
            // like Stripe, the stored session keeps its url and expiry
            Object.assign(pages.sessions[out.id], { url: out.url, expires_at: params.expires_at });
            return out;
          },
          list: async () => ({ data: Object.values(pages.sessions), has_more: false }),
          expire: pages.expireCheckoutSession,
        },
      },
    },
  };

  const catalog: any = {
    getVersionForTenant: async (id?: string) =>
      [OLD, NO_PRICE].find((v) => v.id === id) ?? PUBLISHED,
    getPublishedVersion: async () => PUBLISHED,
    getPublishedCatalog: async () => PUBLISHED,
  };
  const events: any = { emit: jest.fn() };
  const noop: any = { invalidate: jest.fn() };
  const pricing = new PlatformPricingService(prisma, catalog, stripe);
  const lines: any = {
    checkoutAddonLines: async () => ({
      lineItems: b.addon
        ? [
            {
              price_data: {
                currency: "usd",
                unit_amount: toCents(b.addon),
                recurring: { interval: "month" },
                product_data: { name: "Extra" },
              },
              quantity: 1,
            },
          ]
        : [],
      skus: b.addon ? ["EXTRA"] : [],
      invalid: [],
    }),
  };
  const job = new ScheduledPriceChangeService(prisma, stripe, catalog);
  const billing = new BillingService(
    prisma,
    stripe,
    { send: jest.fn() } as any,
    noop,
    events,
    pricing,
    {} as any,
    {} as any,
    lines,
    job,
    undefined,
    undefined,
    undefined,
    catalog,
  );
  const claim = new CatchupClaimService(prisma, stripe, events);
  const catchup = new CatchupCheckoutService(prisma, stripe, pricing, lines, claim, billing);
  const due = new PaymentDueService(prisma, catchup, claim, stripe);
  let sent: { subject: string; text?: string } | undefined;
  const ask = new PayRequestService(
    prisma,
    {
      getSubscription: async () => ({
        planName: "Growth",
        status: tenant.status,
        trialEndsAt: tenant.trialEndsAt,
        selfPay: { eligible: false, reason: "external_payment" },
      }),
    } as any,
    due,
    billing,
    pricing,
    {
      pauseSkippedSelfCancels: async () => new Set(),
      notifyPayRequest: async (_t: string, _k: string, _c: unknown, build: any) => {
        sent = build("Acme");
        return [];
      },
    } as any,
    noop,
  );
  const mutations = new SubscriptionMutationService(
    prisma,
    catalog,
    new ProrationService(prisma, catalog),
    { getSubscription: async () => ({ monthlyPrice: null }) } as any,
    noop,
    events,
    noop,
    stripe,
    {} as any,
    {} as any,
    job,
  );
  const builder = new RfInvoiceBuilder(prisma, pricing);
  const entitlements: any = {
    resolve: async () => ({
      planKey: db.subs[0].planKey,
      planName: "Growth",
      status: tenant.status,
      readOnlyReason: tenant.readOnlyReason,
      planVersionId: version.id,
      trialEndsAt: tenant.trialEndsAt,
    }),
  };
  const screen = new SettingsBillingController(
    new (SubscriptionService as any)(
      prisma,
      catalog,
      entitlements,
      {},
      undefined,
      undefined,
      undefined,
      undefined,
      pricing,
    ),
    {} as any,
    mutations,
    billing,
    {} as any,
  );

  const sum = (lineItems: any[]) =>
    lineItems.reduce((n, l) => n + l.price_data.unit_amount * l.quantity, 0);
  /** The page's lines: charged once today, billed monthly, and the first monthly charge. */
  const page = () => {
    const p = Object.values(pages.sessions).at(-1).params;
    const trialEnd = p.subscription_data?.trial_end;
    return {
      today: sum(p.line_items.filter((l: any) => !l.price_data.recurring)),
      card: sum(p.line_items.filter((l: any) => l.price_data.recurring)),
      firstCharge: trialEnd ? new Date(trialEnd * 1000).toISOString() : null,
      unbilled: p.metadata.unbilledCents,
    };
  };
  return {
    db,
    card,
    catalog,
    stripe,
    pages,
    builder,
    billing,
    pricing,
    due,
    job,
    mutations,
    prisma,
    page,
    /** Pay Now: the banner's amount, then what the opened page charges today and monthly. */
    async payNow() {
      const banner = await due.get("t1");
      await due.pay("t1");
      const { today, card: monthly } = page();
      return { due: banner.amountCents, today, card: monthly };
    },
    /** Ask to Pay: the sheet's monthly figure and every amount its wording names. */
    async askToPay() {
      const view = await ask.view("t1");
      return { sheet: view.price?.monthly, says: view.charge?.match(/\$[\d,]+(\.\d\d)?/g) };
    },
    /** The Ask to Pay mail as the business would receive it. */
    async mail() {
      await ask.ask("t1", "sa1");
      return `${sent!.subject}\n${sent!.text}`;
    },
    /** The page's own "Pay now": what it serves, then the click with exactly that as the shown terms. */
    async clickAsShown() {
      const user: any = { tenantId: "t1", role: "TENANT_ADMIN", sub: "u1" };
      const { selfPay } = (await screen.getSubscription(user)) as any;
      await screen.createCheckout(user, {
        shown: {
          monthly: selfPay.monthly,
          firstFullChargeAt: selfPay.firstFullChargeAt.toISOString(),
          checkoutLines: selfPay.checkoutLines,
          ...(selfPay.chargesToday != null && { chargesToday: selfPay.chargesToday }),
        },
      });
      return { served: selfPay.monthly, charged: page().card };
    },
    async invoiceLines(from: string, to: string) {
      const inv = await builder.build("t1", "MONTHLY", {
        periodStart: new Date(from),
        periodEnd: new Date(to),
      });
      return inv.ok ? inv.lines.map((l: any) => [l.code, l.amount]) : inv.reason;
    },
    /** Every line of the page last opened: name, cents, billed monthly or once. */
    lines: () =>
      Object.values(pages.sessions)
        .at(-1)
        .params.line_items.map((l: any) => [
          l.price_data.product_data?.name ?? l.price_data.product,
          l.price_data.unit_amount * l.quantity,
          l.price_data.recurring ? "monthly" : "once",
        ]),
    async invoice(from: string, to: string) {
      const inv = await builder.build("t1", "MONTHLY", {
        periodStart: new Date(from),
        periodEnd: new Date(to),
      });
      return inv.ok ? toCents(inv.total) : inv.reason;
    },
    /** The ordinary checkout page (the price re-read under the tenant lock). */
    async checkout() {
      await billing.createCheckoutSession("t1", { surface: "ADMIN_LINK" });
      return page();
    },
    /** What the finished-checkout webhook does to the price (private; the same door billing.checkout-resync-reasons uses). */
    finishCheckout: () => (billing as any).resyncPriceAfterCheckout("t1", { id: "cs_1" }),
    atStripe: () => card.amountOf("si_base"),
  };
}

afterEach(() => jest.useRealTimers());

describe("1. one month, with and without the move", () => {
  const paidJan: [string, string] = [JAN1, FEB1];
  const paidJanFeb: [string, string] = [JAN1, MAR1];
  const jan20 = "2027-01-20T15:00:00.000Z";
  const jan30 = "2027-01-30T15:00:00.000Z"; // 72 h past Feb 1: the card starts Mar 1, February is paid today

  it.each<[string, Business, [string, string], [number, number, number]]>([
    // name, business, the invoiced month, [today, monthly on the card, invoice]
    ["far, move cleared", { now: jan20, paid: paidJan }, [FEB1, MAR1], [0, 19900, 19900]],
    ["far, move Feb 1", { now: jan20, paid: paidJan, move: FEB1 }, [FEB1, MAR1], [0, 9900, 9900]],
    ["72 h, move cleared", { now: jan30, paid: paidJan }, [FEB1, MAR1], [19900, 19900, 19900]],
    [
      "72 h, move Feb 1, February's invoice open",
      { now: jan30, paid: paidJan, move: FEB1, openFeb: true },
      [FEB1, MAR1],
      [9900, 9900, 9900],
    ],
    [
      "move Feb 1, paid to Mar 1",
      { now: jan20, paid: paidJanFeb, move: FEB1 },
      [MAR1, APR1],
      [0, 9900, 9900],
    ],
    // the card starts Mar 1, not on the next 1st: the move on Mar 1 still applies to its first charge
    [
      "move Mar 1, paid to Mar 1",
      { now: jan20, paid: paidJanFeb, move: MAR1 },
      [MAR1, APR1],
      [0, 9900, 9900],
    ],
  ])("%s", async (_n, business, month, [today, monthly, invoice]) => {
    const w = world(business);
    const ask = await w.askToPay();
    const got = { ...(await w.payNow()), invoice: await w.invoice(...month), ask };
    const dollars = `$${monthly / 100}.00`;
    expect(got).toEqual({
      due: today,
      today,
      card: monthly,
      invoice,
      ask: {
        sheet: monthly / 100,
        says: today ? [`$${today / 100}.00`, dollars] : [dollars],
      },
    });
  });
});

it("2. two unpaid months, one on each side of the move: January $199 + February $99", async () => {
  const w = world({
    now: "2027-01-30T15:00:00.000Z",
    paid: ["2026-12-01T12:00:00.000Z", JAN1],
    move: FEB1,
  });
  expect({
    ...(await w.payNow()),
    january: await w.invoice(JAN1, FEB1),
    february: await w.invoice(FEB1, MAR1),
  }).toEqual({ due: 29800, today: 29800, card: 9900, january: 19900, february: 9900 });
});

describe("3 / F. a mid-month move (Jan 15) leaves January at the price of its first day", () => {
  const now = "2027-01-08T15:00:00.000Z";
  const to = (d: string) => `2027-01-${d}T12:00:00.000Z`;
  const DEC1 = "2026-12-01T12:00:00.000Z";

  it.each<[string, [string, string], number]>([
    // January starts before the move: $199
    ["all of January unpaid", [DEC1, JAN1], 19900],
    // Dec 15 to Jan 1 is $199 x 17/31 = 109.13, plus January 199.00
    ["paid to Dec 15", [DEC1, "2026-12-15T12:00:00.000Z"], 30813],
    // $199 x 22/31
    ["paid to Jan 10", [JAN1, to("10")], 14123],
    // $99 x 12/31: this stretch starts after the move
    ["paid to Jan 20", [JAN1, to("20")], 3832],
  ])("Pay Now, %s; the card from Feb 1 is $99", async (_n, paid, today) => {
    const w = world({ now, paid, move: JAN15 });
    expect({ ...(await w.payNow()), february: await w.invoice(FEB1, MAR1) }).toEqual({
      due: today,
      today,
      card: 9900,
      february: 9900,
    });
  });

  it.each<[string, string, string]>([
    ["Jan 10", "10", "14123"],
    ["Jan 20", "20", "3832"],
  ])(
    "checkout after an ended card, paid to %s: the days up to the card's start",
    async (_n, day, unbilled) => {
      const w = world({
        now,
        paid: [JAN1, to(day)],
        move: JAN15,
        cardEnded: true,
        sub: { externalPayment: true },
      });
      expect(await w.checkout()).toEqual({ today: 0, card: 9900, firstCharge: FEB1, unbilled });
    },
  );
});

it("4. a special price is the price before and after the move, everywhere", async () => {
  const b: Business = {
    now: "2027-01-30T15:00:00.000Z",
    paid: [JAN1, FEB1],
    move: FEB1,
    special: 150,
  };
  const hand = world(b);
  const ask = await hand.askToPay();
  expect({
    ...(await hand.payNow()),
    ask,
    january: await hand.invoice(JAN1, FEB1),
    february: await hand.invoice(FEB1, MAR1),
  }).toEqual({
    due: 15000,
    today: 15000,
    card: 15000,
    ask: { sheet: 150, says: ["$150.00", "$150.00"] },
    january: 15000,
    february: 15000,
  });

  const noCard = world({ ...b, paid: undefined, sub: { externalPayment: false } });
  expect((await noCard.checkout()).card).toBe(15000);

  const payer = world({ ...b, sub: { stripeSubId: "sub_1" }, stripeCents: 15000 });
  await expect(payer.job.apply("t1")).resolves.toEqual({
    applied: false,
    reason: "already_applied",
  });
});

it("4b. W-3058: a move the business scheduled leaves the special price behind: $150, then $99, everywhere", async () => {
  const b: Business = {
    now: "2027-01-30T15:00:00.000Z",
    paid: [JAN1, FEB1],
    move: FEB1,
    special: 150,
    sub: { priceOverridePlanKey: "GROWTH" },
  };
  const hand = world(b);
  expect({
    ...(await hand.payNow()),
    january: await hand.invoice(JAN1, FEB1),
    february: await hand.invoice(FEB1, MAR1),
  }).toMatchObject({ card: 9900, january: 15000, february: 9900 });

  const payer = world({
    ...b,
    sub: { ...b.sub, stripeSubId: "sub_1" },
    stripeCents: 15000,
  });
  await expect(payer.job.apply("t1")).resolves.toMatchObject({ applied: true });
});

it("5. the lower package costs more than the old kept price ($79): months after the move cost $99", async () => {
  const b: Business = {
    now: "2027-01-30T15:00:00.000Z",
    paid: ["2026-12-01T12:00:00.000Z", JAN1],
    move: FEB1,
    version: OLD,
  };
  const w = world(b);
  expect({
    ...(await w.payNow()),
    january: await w.invoice(JAN1, FEB1),
    february: await w.invoice(FEB1, MAR1),
  }).toEqual({ due: 17800, today: 17800, card: 9900, january: 7900, february: 9900 });

  const payer = world({ ...b, sub: { stripeSubId: "sub_1" }, stripeCents: 7900 });
  await payer.job.apply("t1");
  expect(payer.atStripe()).toBe(9900);
});

describe("6. paid after the move's date, before the nightly change: the card starts at $99", () => {
  const now = "2027-02-01T18:00:00.000Z";

  it("Pay Now", async () => {
    const w = world({ now, paid: [JAN1, FEB1], move: FEB1 });
    expect(await w.payNow()).toEqual({ due: 9900, today: 9900, card: 9900 });
  });

  it("checkout with no card", async () => {
    const w = world({ now, move: FEB1, sub: { externalPayment: false } });
    expect((await w.checkout()).card).toBe(9900);
  });
});

describe("7 / E. after the checkout the card is at the price of its first charge (Feb 1)", () => {
  const finished = (move: string, stripeCents: number): Business => ({
    now: "2027-01-30T15:00:00.000Z",
    move,
    stripeCents,
    firstCharge: FEB1,
    sub: { stripeSubId: "sub_1", externalPayment: false },
  });

  it.each([
    ["the page started it at $99: it stays", FEB1, 9900, 9900],
    ["the page was priced at $199: it goes to $99", FEB1, 19900, 9900],
    ["the move is after the first charge: $199 stays", MAR1, 19900, 19900],
  ])("%s, and the package does not change", async (_n, move, start, after) => {
    const w = world(finished(move, start));
    await w.finishCheckout();
    expect({
      atStripe: w.atStripe(),
      planKey: w.db.subs[0].planKey,
      moveTo: w.db.subs[0].downgradeToPlanKey,
    }).toEqual({ atStripe: after, planKey: "GROWTH", moveTo: "STARTER" });
  });

  it("a failed price read still throws, so Stripe sends the message again", async () => {
    const w = world(finished(FEB1, 19900));
    jest.spyOn(w.catalog, "getVersionForTenant").mockRejectedValue(new Error("db down"));
    await expect(w.finishCheckout()).rejects.toThrow();
    expect(w.atStripe()).toBe(19900);
  });
});

it("10. a business still in a trial with no card has no period end, so no move can be scheduled", async () => {
  const w = world({ now: "2027-01-20T15:00:00.000Z", status: "TRIAL", sub: { periodEnd: null } });
  await expect(w.mutations.downgrade("t1", "STARTER", [])).rejects.toThrow("no billing period end");
  expect(w.db.subs[0].downgradeToPlanKey).toBeNull();
});

describe("11. a move within hours of the card's first charge (Feb 1 12:00Z; business in Chicago)", () => {
  it.each([
    ["Jan 31 18:00 local", "2027-02-01T00:00:00.000Z"],
    ["Jan 31 23:00 local", "2027-02-01T05:00:00.000Z"],
    ["Feb 1 01:00 local", "2027-02-01T07:00:00.000Z"],
    ["Feb 1 12:00 local, after the 12:00Z boundary", "2027-02-01T18:00:00.000Z"],
  ])("%s: invoice, Pay Now and the 48-hour job all say February is $99", async (_n, move) => {
    const hand = world({ now: "2027-01-20T15:00:00.000Z", paid: [JAN1, move], move });
    const invoice = await hand.invoice(FEB1, MAR1);
    await hand.payNow();
    const { card, firstCharge } = hand.page();

    const twoHoursBefore = new Date(Date.parse(move) - 2 * 3600_000).toISOString();
    const payer = world({ now: twoHoursBefore, move, sub: { stripeSubId: "sub_1" } });
    await payer.job.apply("t1");

    expect({ invoice, card, firstCharge, job: payer.atStripe() }).toEqual({
      invoice: 9900,
      card: 9900,
      firstCharge: FEB1,
      job: 9900,
    });
  });
});

it("12. a page opened the day before a mid-month move and paid after it: January $199, then $99", async () => {
  const b: Business = {
    now: "2027-01-14T15:00:00.000Z",
    paid: ["2026-12-01T12:00:00.000Z", JAN1],
    move: JAN15,
  };
  const w = world(b);
  await w.payNow();
  const { today, card, firstCharge } = w.page(); // Stripe charges what the page was built with

  const done = world({
    ...b,
    now: "2027-01-15T14:00:00.000Z",
    stripeCents: card,
    firstCharge: FEB1,
    sub: { stripeSubId: "sub_1", externalPayment: false },
  });
  await done.finishCheckout();

  expect({ today, card, firstCharge, afterFinish: done.atStripe() }).toEqual({
    today: 19900,
    card: 9900,
    firstCharge: FEB1,
    afterFinish: 9900,
  });
});

describe("A. a move to a package with no price stops nothing for the months before it", () => {
  const b: Business = {
    now: "2027-01-30T15:00:00.000Z",
    paid: [JAN1, FEB1],
    move: APR1,
    version: NO_PRICE,
  };

  it("Pay Now, Ask to Pay and the invoice", async () => {
    const w = world(b);
    const ask = await w.askToPay();
    expect({ ...(await w.payNow()), ask, invoice: await w.invoice(FEB1, MAR1) }).toEqual({
      due: 19900,
      today: 19900,
      card: 19900,
      ask: { sheet: 199, says: ["$199.00", "$199.00"] },
      invoice: 19900,
    });
  });

  it("checkout", async () => {
    const w = world({ ...b, paid: undefined, sub: { externalPayment: false } });
    expect((await w.checkout()).card).toBe(19900);
  });

  it("a month after the move: Pay Now keeps charging today's price", async () => {
    const w = world({ ...b, move: FEB1 });
    expect(await w.payNow()).toEqual({ due: 19900, today: 19900, card: 19900 });
  });
});

describe("B. the price the page serves, the click and the checkout are one number", () => {
  const trial: Business = {
    now: "2027-01-20T15:00:00.000Z",
    status: "TRIAL",
    trialEndsAt: "2027-02-15T12:00:00.000Z", // first charge Mar 1
    move: FEB1,
    sub: { externalPayment: false },
  };
  const expired: Business = {
    now: "2027-01-20T15:00:00.000Z",
    status: "READ_ONLY",
    lockReason: "trial_expired",
    move: FEB1,
    sub: { externalPayment: false },
  };

  it.each<[string, Business, number]>([
    ["a trial first charged after the move", trial, 99],
    ["trial over, clicked after the move", { ...expired, now: "2027-02-01T18:00:00.000Z" }, 99],
    ["trial over, clicked before the move (today's price)", expired, 199],
  ])("%s", async (_n, business, price) => {
    const w = world(business);
    await expect(w.clickAsShown()).resolves.toEqual({ served: price, charged: price * 100 });
  });
});

it("C. checkout without a trial prices the card at today; the 48-hour job lowers it later", async () => {
  const w = world({
    now: "2027-01-20T15:00:00.000Z",
    move: FEB1,
    sub: { externalPayment: false },
  });
  expect(await w.checkout()).toMatchObject({ card: 19900, firstCharge: null });

  const later = world({
    now: "2027-01-30T15:00:00.000Z",
    move: FEB1,
    sub: { stripeSubId: "sub_1" },
  });
  await later.job.apply("t1");
  expect(later.atStripe()).toBe(9900);
});

describe("D. after a trial, the month due today is priced at its own first day", () => {
  const b: Business = {
    now: "2027-01-29T15:00:00.000Z",
    status: "TRIAL",
    trialEndsAt: "2027-01-30T12:00:00.000Z", // February is due today, the card starts Mar 1
    sub: { externalPayment: false },
  };

  it.each([
    ["move Mar 1: February is $199, the card $99", MAR1, 19900],
    ["move Feb 1: February and the card are $99", FEB1, 9900],
  ])("%s", async (_n, move, today) => {
    const w = world({ ...b, move });
    expect(await w.checkout()).toMatchObject({ today, card: 9900, firstCharge: MAR1 });
  });

  it("with a picked plan the line and quotedMonthly are one number", async () => {
    const w = world({ ...b, move: FEB1 });
    await w.billing.createCheckoutSession("t1", {
      surface: "TENANT_SELF",
      pick: { planKey: "GROWTH", gate: async () => {} },
    });
    const { metadata } = Object.values(w.pages.sessions).at(-1).params;
    expect(w.page().card).toBe(Number(metadata.quotedMonthly) * 100);
  });
});

it("G. Ask to Pay: sheet, mail and card take the amount and the date from the same plan", async () => {
  const w = world({
    now: "2026-12-15T15:00:00.000Z",
    paid: ["2026-12-01T12:00:00.000Z", FEB1],
    move: FEB1,
  });
  const { sheet } = await w.askToPay();
  const mail = await w.mail();
  await w.payNow();
  const { card, firstCharge } = w.page();
  expect({
    sheet,
    mailed: mail.match(/\$\d[\d,]*\.\d\d/g),
    date: mail.match(/first charge is \S+ on ([^.]+)\./)?.[1],
    card,
    firstCharge,
  }).toEqual({
    sheet: 99,
    mailed: ["$99.00", "$99.00", "$99.00"],
    date: "February 1",
    card: 9900,
    firstCharge: FEB1,
  });
});

describe("H. the business's own 'keep my plan' and 'cancel' close an open payment page", () => {
  const b: Business = {
    now: "2027-01-20T15:00:00.000Z",
    move: FEB1,
    sub: { externalPayment: false, periodEnd: new Date(FEB1) },
  };
  const open = async () => {
    const w = world(b);
    await w.checkout();
    return w;
  };

  it.each(["resume", "cancel"] as const)("%s closes it", async (action) => {
    const w = await open();
    await w.mutations[action]("t1");
    expect(Object.values(w.pages.sessions).map((p) => p.status)).toEqual(["expired"]);
  });

  it.each(["resume", "cancel"] as const)(
    "%s still saves when the page can't be closed",
    async (action) => {
      const w = await open();
      w.stripe.client.checkout.sessions.list = async () => {
        throw new Error("stripe down");
      };
      await w.mutations[action]("t1");
      expect(w.db.subs[0].downgradeToPlanKey).toBeNull();
    },
  );
});

describe("13 / I. no move: the same package, lines, mail and invoice", () => {
  const now = "2027-01-30T15:00:00.000Z";
  const paid: [string, string] = [JAN1, FEB1];

  it.each<[string, Business, number, number]>([
    // name, business, today, monthly
    ["monthly", { now, paid }, 19900, 19900],
    ["with a $25 add-on", { now, paid, addon: 25 }, 22400, 22400],
    ["special price", { now, paid, special: 150 }, 15000, 15000],
    // Jan 20 to Feb 1 is $199 x 12/31 = 77.03, plus February 199.00
    ["paid to Jan 20", { now, paid: [JAN1, "2027-01-20T12:00:00.000Z"] }, 27603, 19900],
  ])("%s", async (_n, business, today, monthly) => {
    const w = world(business);
    const mail = await w.mail();
    const got = await w.payNow();
    const addon = business.addon ? business.addon * 100 : 0;
    const usd = (c: number) => `$${(c / 100).toFixed(2)}`;

    expect(got).toEqual({ due: today, today, card: monthly });
    expect(w.lines().filter((l: unknown[]) => l[2] === "monthly")).toEqual([
      ["rf_plan_growth", monthly - addon, "monthly"],
      ...(addon ? [["Extra", addon, "monthly"]] : []),
    ]);
    expect(await w.invoiceLines(FEB1, MAR1)).toEqual([
      ["GROWTH", (monthly - addon) / 100],
      ...(addon ? [["EXTRA", addon / 100]] : []),
    ]);
    expect(mail).toContain(`${usd(monthly)} for your RouteFlow plan`);
    expect(mail).toContain(`for the Growth plan: ${usd(monthly)} a month.`);
    expect(mail).toContain(`${usd(today)} for `);
    expect(mail).toContain(`then ${usd(monthly)} on the 1st of each month`);
  });

  it("an open catch-up page is handed back, not remade", async () => {
    const w = world({ now, paid });
    const first = await w.due.pay("t1");
    await expect(w.due.pay("t1")).resolves.toEqual(first);
    expect(Object.keys(w.pages.sessions)).toHaveLength(1);
    expect(w.page()).toMatchObject({ today: 19900, card: 19900, firstCharge: MAR1 });
  });
});

describe("J. a rest of days joined to the next month: each is priced at its own first day", () => {
  const b: Business = {
    now: "2027-01-30T15:00:00.000Z",
    paid: [JAN1, "2027-01-30T12:00:00.000Z"],
    move: FEB1,
  };

  it("the invoice: Jan 30 and 31 at $199, February at $99", async () => {
    const window = nextBillingWindow(new Date("2027-01-30T12:00:00.000Z"), "MONTHLY");
    expect(window.periodEnd.toISOString()).toBe(MAR1);
    expect(await world(b).builder.build("t1", "MONTHLY", window)).toMatchObject({
      lines: [
        // $199 x 2/31
        { code: "GROWTH", label: "Growth plan (monthly), prorated 2/31 days", amount: 12.84 },
        { code: "STARTER", label: "Starter plan (monthly)", amount: 99 },
      ],
      total: 111.84,
    });
  });

  it("Pay Now charges the same, and the card starts Mar 1 at $99", async () => {
    const w = world(b);
    expect(await w.payNow()).toEqual({ due: 11184, today: 11184, card: 9900 });
    expect(w.page().firstCharge).toBe(MAR1);
  });
});

it.each<[string, Business, number]>([
  [
    "paid to Dec 15, move Jan 15",
    {
      now: "2027-01-08T15:00:00.000Z",
      paid: ["2026-12-01T12:00:00.000Z", "2026-12-15T12:00:00.000Z"],
      move: JAN15,
    },
    30813,
  ],
  [
    "paid to Jan 15, move that day",
    { now: "2027-01-08T15:00:00.000Z", paid: [JAN1, JAN15], move: JAN15 },
    5429,
  ],
  [
    "two unpaid months, the move between them",
    { now: "2027-01-30T15:00:00.000Z", paid: ["2026-12-01T12:00:00.000Z", JAN1], move: FEB1 },
    29800,
  ],
  [
    "paid to Jan 30, move Feb 1",
    { now: "2027-01-30T15:00:00.000Z", paid: [JAN1, "2027-01-30T12:00:00.000Z"], move: FEB1 },
    11184,
  ],
  ["no move", { now: "2027-01-30T15:00:00.000Z", paid: [JAN1, "2027-01-20T12:00:00.000Z"] }, 27603],
])(
  "K. %s: the invoices one after the other add up to what Pay Now charges",
  async (_n, b, total) => {
    const w = world(b);
    await w.payNow();
    const { today, firstCharge } = w.page();
    let end = new Date(b.paid![1]);
    let invoiced = 0;
    while (end.toISOString() < firstCharge!) {
      const window = nextBillingWindow(end, "MONTHLY");
      const made = await w.invoice(
        window.periodStart.toISOString(),
        window.periodEnd.toISOString(),
      );
      invoiced += made as number;
      end = window.periodEnd;
    }
    expect({ invoiced, today, end: end.toISOString() }).toEqual({
      invoiced: total,
      today: total,
      end: firstCharge,
    });
  },
);

describe("L. the business's own second downgrade moves the card off the first target", () => {
  const b: Business = {
    now: "2027-01-20T15:00:00.000Z",
    planKey: "SCALE",
    move: FEB1,
    to: "GROWTH",
    stripeCents: 19900, // Growth's price is already on the card
    sub: { stripeSubId: "sub_1", externalPayment: false, periodEnd: new Date(FEB1) },
  };

  it.each([
    ["days before the date: back to today's $499", b.now, 49900],
    ["in the last hour: Starter's $99 at once", "2027-02-01T11:30:00.000Z", 9900],
  ])("%s", async (_n, now, card) => {
    const w = world({ ...b, now });
    await w.mutations.downgrade("t1", "STARTER", []);
    expect(w.atStripe()).toBe(card);
  });
});

describe("M. a change saved in the last hour before its date is on the card at once", () => {
  const b: Business = {
    now: "2027-02-01T11:30:00.000Z",
    sub: { stripeSubId: "sub_1", externalPayment: false, periodEnd: new Date(FEB1) },
  };

  it("changed at 11:30 for 12:00", async () => {
    const w = world(b);
    await w.mutations.downgrade("t1", "STARTER", []);
    expect(w.atStripe()).toBe(9900);
  });

  it("away and back within the hour", async () => {
    const w = world(b);
    const seen: unknown[] = [];
    for (const step of ["down", "keep", "down"]) {
      if (step === "keep") await w.mutations.resume("t1");
      else await w.mutations.downgrade("t1", "STARTER", []);
      seen.push(w.atStripe());
    }
    expect(seen).toEqual([9900, 19900, 9900]);
  });

  /** The office's own door, on the same database and card. */
  const office = (w: ReturnType<typeof world>) => {
    Object.assign(w.db.prisma.tenant, {
      update: async () => ({ id: "t1", slug: "qa-acme", plan: "PROFESSIONAL" }),
      updateMany: async () => ({ count: 1 }),
    });
    const noop = { invalidate: jest.fn() };
    const transition = {
      prepare: async () => ({}),
      onPlanChange: async () => {},
      transactionOptions: () => undefined,
      invalidateCaches: () => {},
    };
    return new (PlatformAdminService as any)(
      w.prisma,
      {},
      {},
      {},
      w.billing,
      w.pricing,
      w.catalog,
      {},
      noop,
      { emit: jest.fn() },
      {},
      noop,
      { log: async () => {} },
      {},
      {},
      {},
      transition,
      w.stripe,
      w.job,
    ) as PlatformAdminService;
  };

  it("the office clears the change at 11:20, the business schedules it again at 11:40", async () => {
    const w = world({
      ...b,
      now: "2027-02-01T11:20:00.000Z",
      planKey: "SCALE",
      move: FEB1,
      to: "GROWTH",
      stripeCents: 24900,
    });
    const version = {
      ...PUBLISHED,
      definitions: [
        def("STARTER", "Starter", 99),
        def("GROWTH", "Growth", 249),
        PUBLISHED.definitions[2],
      ],
    };
    w.catalog.getVersionForTenant = async () => version;
    w.catalog.getPublishedVersion = async () => version;
    w.catalog.getPublishedCatalog = async () => version;
    w.card.state.metadata.scheduledPrice = "SCALE:24900";

    await office(w).updatePlan("t1", { plan: "PROFESSIONAL" } as any, "sa1");
    const cleared = [w.db.subs[0].downgradeToPlanKey, w.atStripe()];
    jest.setSystemTime(new Date("2027-02-01T11:40:00.000Z"));
    await w.mutations.downgrade("t1", "GROWTH", []);
    expect([cleared, w.atStripe()]).toEqual([[null, 49900], 24900]);
  });

  it.each(["resume", "cancel"] as const)("%s restores inside the hour too", async (action) => {
    const w = world({ ...b, move: FEB1, stripeCents: 9900 });
    await w.mutations[action]("t1");
    expect(w.atStripe()).toBe(19900);
  });
});

describe("N. a card a payment page started at the moved price carries the note the undo reads", () => {
  const paidByHand: Business = {
    now: "2027-01-20T15:00:00.000Z",
    paid: [JAN1, FEB1],
    move: FEB1,
  };
  /** Stripe makes the subscription from the page last opened: its price, first charge and metadata. */
  const startFromPage = (w: ReturnType<typeof world>) => {
    const p = Object.values(w.pages.sessions).at(-1).params;
    w.card.state.status = p.subscription_data.trial_end ? "trialing" : "active";
    w.card.state.items[0].price.unit_amount = p.line_items[0].price_data.unit_amount;
    Object.assign(w.card.state.metadata, p.subscription_data.metadata);
    const read = w.card.getSubscription.getMockImplementation()!;
    w.card.getSubscription.mockImplementation(async () => ({
      ...(await read()),
      trial_end: p.subscription_data.trial_end,
    }));
    Object.assign(w.db.subs[0], { stripeSubId: "sub_1", externalPayment: false });
  };
  const listPriceBecomes = (w: ReturnType<typeof world>, starter: number) => {
    const version = {
      ...PUBLISHED,
      definitions: [def("STARTER", "Starter", starter), ...PUBLISHED.definitions.slice(1)],
    };
    w.catalog.getVersionForTenant = async () => version;
    w.catalog.getPublishedVersion = async () => version;
  };

  it.each<[string, Business, (w: ReturnType<typeof world>) => Promise<unknown>]>([
    ["the ordinary page", { ...paidByHand, cardEnded: true }, (w) => w.checkout()],
    ["the catch-up page", { ...paidByHand, now: "2027-01-30T15:00:00.000Z" }, (w) => w.payNow()],
  ])("%s: keep my plan puts the old price back", async (_n, business, open) => {
    const w = world(business);
    await open(w);
    startFromPage(w);
    await w.finishCheckout();
    expect(w.atStripe()).toBe(9900);
    listPriceBecomes(w, 89);
    await w.mutations.resume("t1");
    expect(w.atStripe()).toBe(19900);
  });

  const trial: Business = {
    now: "2027-01-29T15:00:00.000Z",
    status: "TRIAL",
    trialEndsAt: "2027-01-30T12:00:00.000Z",
    move: FEB1,
    sub: { externalPayment: false },
  };
  it.each([
    ["the same package", "GROWTH", { scheduledPrice: "GROWTH:9900" }],
    ["a different package", "SCALE", undefined],
  ])("a pick of %s", async (_n, planKey, metadata) => {
    const w = world(trial);
    await w.billing.createCheckoutSession("t1", {
      surface: "TENANT_SELF",
      pick: { planKey, gate: async () => {} },
    });
    expect(Object.values(w.pages.sessions).at(-1).params.subscription_data.metadata).toEqual(
      metadata,
    );
  });

  const finished = (move: string, stripeCents: number): Business => ({
    now: "2027-01-30T15:00:00.000Z",
    move,
    stripeCents,
    firstCharge: FEB1,
    sub: { stripeSubId: "sub_1", externalPayment: false },
  });

  it("the push after the checkout notes a price it changes to the moved one", async () => {
    const w = world(finished(FEB1, 19900));
    await w.finishCheckout();
    expect(w.card.state.metadata).toEqual({ scheduledPrice: "GROWTH:9900" });
  });

  it("the push after the checkout clears the note when it sets today's price back", async () => {
    const w = world(finished(MAR1, 9900));
    w.card.state.metadata.scheduledPrice = "GROWTH:9900";
    await w.finishCheckout();
    expect([w.atStripe(), w.card.state.metadata]).toEqual([19900, {}]);
  });

  it.each<[string, Business, (w: ReturnType<typeof world>) => Promise<unknown>, unknown]>([
    [
      "ordinary",
      { ...paidByHand, move: undefined, cardEnded: true },
      (w) => w.checkout(),
      undefined,
    ],
    [
      "ordinary with an add-on",
      { ...paidByHand, move: undefined, cardEnded: true, addon: 25 },
      (w) => w.checkout(),
      { tenantId: "t1", addonSkus: "EXTRA" },
    ],
    [
      "catch-up",
      { ...paidByHand, move: undefined, now: "2027-01-30T15:00:00.000Z" },
      (w) => w.payNow(),
      {
        tenantId: "t1",
        catchup: expect.any(String),
        catchup_from: FEB1,
        catchup_to: MAR1,
      },
    ],
  ])("no move, %s page: the metadata it has today", async (_n, business, open, metadata) => {
    const w = world(business);
    await open(w);
    expect(Object.values(w.pages.sessions).at(-1).params.subscription_data.metadata).toEqual(
      metadata,
    );
  });

  /**
   * The real completion: only the database and Stripe are stand-ins. `hook` is the plan-change switch; `paidAt`
   * a payment after the nightly job applied the move (the row as that job leaves it),
   * `during`: the job saves between the completion's read and its write.
   */
  const completeFromPage = async (
    w: ReturnType<typeof world>,
    {
      hook = true,
      paidAt = "",
      during = false,
    }: { hook?: boolean; paidAt?: string; during?: boolean } = {},
  ) => {
    const { id, params } = Object.values(w.pages.sessions).at(-1) as any;
    const created = Math.floor(Date.now() / 1000);
    startFromPage(w);
    const row: any = w.db.subs[0];
    const { subscription: _s, ...own } = (await (w.prisma.tenant as any).findUnique()) as any;
    const tenant: any = { ...own, ...row.tenant, readOnlyReason: null };
    if (paidAt) pinWallClock(paidAt);
    const night = () => {
      Object.assign(row, {
        planKey: "STARTER",
        basePriceSnapshot: 99,
        downgradeToPlanKey: null,
        downgradeEffectiveAt: null,
      });
      tenant.plan = row.tenant.plan = "STARTER";
    };
    if (paidAt && !during) night();
    row.tenant.plan = tenant.plan;
    Object.assign(row, { stripeSubId: null, externalPayment: true });
    const read = w.card.getSubscription.getMockImplementation()!;
    w.card.getSubscription.mockImplementation(async () => ({
      ...(await read()),
      customer: "cus_1",
    }));
    const db: any = w.prisma;
    const find = db.tenant.findUnique;
    const write = async ({ data }: any) => {
      Object.assign(tenant, data);
      row.tenant.status = tenant.status;
    };
    db.tenant = {
      findUnique: async () => ({ ...(await find()), ...tenant }),
      findUniqueOrThrow: async () => ({ ...tenant }),
      update: write,
      updateMany: async (q: any) => {
        if (q.data.status === tenant.status) return { count: 0 };
        await write(q);
        return { count: 1 };
      },
    };
    db.tenantSubscription.upsert = async ({ update }: any) => ({ ...Object.assign(row, update) });
    // the nightly job leaves a snapshot only while the switch is on
    db.tenantFeatureConfigSnapshot = {
      findFirst: async () => (hook && paidAt ? { id: "s1" } : null),
    };
    db.$executeRaw = async () => 0;
    const readSub = db.tenantSubscription.findUnique;
    db.tenantSubscription.findUnique = async (q: any) => ({ ...(await readSub(q)) }); // a read is a copy
    let waiting = during;
    db.$transaction = async (fn: any) => {
      if (waiting) night();
      waiting = false;
      return fn(db);
    };
    const billing = w.billing as any;
    billing.planTransition = {
      isEnabled: async () => hook,
      prepare: async () => ({ enabled: true }),
      onPlanChange: async () => {},
      invalidateCaches: () => {},
    };
    Object.assign(billing.mutations, {
      inclusionCatalog: async () => undefined,
      adoptCheckoutAddons: async () => {},
      invalidatePlanCaches: () => {},
    });
    billing.billingNotification = { notifyCheckoutPlanNotApplied: async () => {} };
    jest.spyOn(billing, "syncCoupon").mockResolvedValue(undefined);
    const session = {
      id,
      created,
      metadata: params.metadata,
      subscription: "sub_1",
      customer: "cus_1",
      payment_status: "paid",
    };
    /** Stripe's message, as delivered (and delivered again). */
    const deliver = () => billing.onCheckoutCompleted(session);
    if (during) await expect(deliver()).rejects.toThrow("the checkout is retried");
    await deliver();
    const booked = () =>
      billing.events.emit.mock.calls
        .filter((c: any[]) => typeof c[3]?.amountDelta === "number")
        .map((c: any[]) => [c[1], c[3].amountDelta]);
    return { row, tenant, booked, deliver };
  };
  const counted: Business = { ...paidByHand, cardEnded: true, sub: { basePriceSnapshot: 199 } };
  it.each<[string, Business, string, number, unknown, number]>([
    ["a counted business, same package", counted, "GROWTH", 199, [["plan.changed", 0]], 9900],
    ["a trial, same package", trial, "GROWTH", 199, [["subscription.resumed", 199]], 9900],
    ["a counted business, other package", counted, "SCALE", 499, [["plan.changed", 300]], 49900],
  ])(
    "completion for %s books its own price once",
    async (_n, business, planKey, base, booked, card) => {
      const w = world(business);
      await w.billing.createCheckoutSession("t1", {
        surface: "TENANT_SELF",
        pick: { planKey, gate: async () => {} },
      });
      const done = await completeFromPage(w);
      expect([done.row.planKey, done.row.basePriceSnapshot, done.booked(), w.atStripe()]).toEqual([
        planKey,
        base,
        booked,
        card,
      ]);
      // as an upgrade does: a business that pays for another package isn't moved off it by its old plan
      expect(done.row.downgradeToPlanKey).toBe(planKey === "GROWTH" ? "STARTER" : null);
    },
  );

  const open = {
    "the catch-up page": (w: ReturnType<typeof world>) => w.payNow(),
    "the ordinary page": (w: ReturnType<typeof world>) => w.checkout(),
    "a same-package pick": (w: ReturnType<typeof world>) =>
      w.billing.createCheckoutSession("t1", {
        surface: "TENANT_SELF",
        pick: { planKey: "GROWTH", gate: async () => {} },
      }),
  };
  const sold = (now: string, ordinary: boolean): Business => ({
    ...paidByHand,
    now,
    cardEnded: ordinary,
    sub: { basePriceSnapshot: 199 },
  });
  /** The move is Feb 1 12:00Z; the job runs Feb 2 02:00Z; a page lives 23 hours. */
  const late: [string, keyof typeof open, Business, string][] = [
    [
      "catch-up, opened after the date",
      "the catch-up page",
      sold("2027-02-01T18:00:00.000Z", false),
      "2027-02-02T14:00:00.000Z",
    ],
    [
      "catch-up, opened before the date",
      "the catch-up page",
      sold("2027-02-01T05:00:00.000Z", false),
      "2027-02-02T03:00:00.000Z",
    ],
    [
      "ordinary, opened after the date",
      "the ordinary page",
      sold("2027-02-01T18:00:00.000Z", true),
      "2027-02-02T14:00:00.000Z",
    ],
    [
      "a pick, opened after the date",
      "a same-package pick",
      sold("2027-02-01T18:00:00.000Z", true),
      "2027-02-02T14:00:00.000Z",
    ],
  ];
  it.each(
    late.flatMap((c) => [false, true].map((hook) => [c[0], hook, c[1], c[2], c[3]] as const)),
  )(
    "%s, paid after the night (switch on: %s): the lower package stays",
    async (_n, hook, page, business, paidAt) => {
      const w = world(business);
      await open[page](w);
      expect(
        Object.values(w.pages.sessions).at(-1).params.subscription_data.metadata,
      ).toMatchObject({ scheduledPrice: "GROWTH:9900" });
      const done = await completeFromPage(w, { hook, paidAt });
      await done.deliver();
      expect([done.row.planKey, done.tenant.plan, done.row.basePriceSnapshot]).toEqual([
        "STARTER",
        "STARTER",
        99,
      ]);
      expect([done.booked(), w.atStripe(), done.row.downgradeToPlanKey]).toEqual([[], 9900, null]);
      // the applied marker names the package held, not the one the page was opened on
      expect(w.db.audits.map((a) => a.meta?.toPlanKey).filter(Boolean)).toEqual(["STARTER"]);
    },
  );

  it.each([false, true])(
    "the nightly job saves while the payment is being applied (switch on: %s): Stripe sends again, the lower package stays",
    async (hook) => {
      const w = world(late[0][2]);
      await open["the catch-up page"](w);
      const done = await completeFromPage(w, { hook, paidAt: late[0][3], during: true });
      expect([done.row.planKey, done.tenant.plan, done.row.basePriceSnapshot]).toEqual([
        "STARTER",
        "STARTER",
        99,
      ]);
      expect([done.booked(), w.atStripe()]).toEqual([[], 9900]);
    },
  );

  /** A page sold at today's $199 before the move (no trial, so no note): what master does, this leaves alone. */
  const before: Business = {
    now: "2027-01-20T15:00:00.000Z",
    move: "2027-01-21T00:00:00.000Z",
    sub: { externalPayment: false, basePriceSnapshot: 199 },
  };
  // the values master (ea3f65b4bd) gives: with the switch off, the old package comes back
  const stays = ["STARTER", "STARTER", 99, [], 9900, null];
  it.each<[keyof typeof open, boolean, unknown]>([
    ["the ordinary page", false, ["GROWTH", "STARTER", 199, [["plan.changed", 100]], 19900, null]],
    ["the ordinary page", true, stays],
    ["a same-package pick", false, ["GROWTH", "TEAM", 199, [["plan.changed", 100]], 19900, null]],
    ["a same-package pick", true, stays],
  ])(
    "%s opened before the move, paid after the night (switch on: %s): as on master",
    async (page, hook, out) => {
      const w = world(before);
      await open[page](w);
      const params = Object.values(w.pages.sessions).at(-1).params;
      expect(params.subscription_data.metadata?.scheduledPrice).toBeUndefined();
      expect(params.line_items[0].price_data.unit_amount).toBe(19900);
      const done = await completeFromPage(w, { hook, paidAt: "2027-01-21T03:00:00.000Z" });
      expect([
        done.row.planKey,
        done.tenant.plan,
        done.row.basePriceSnapshot,
        done.booked(),
        w.atStripe(),
        done.row.downgradeToPlanKey,
      ]).toEqual(out);
    },
  );

  it.each([false, true])(
    "a pick of another package still applies after the night (switch on: %s)",
    async (hook) => {
      const w = world(sold("2027-02-01T18:00:00.000Z", true));
      await w.billing.createCheckoutSession("t1", {
        surface: "TENANT_SELF",
        pick: { planKey: "SCALE", gate: async () => {} },
      });
      // picked before the night, so no snapshot is newer than the page in this stand-in
      const done = await completeFromPage(w, { hook });
      expect([done.row.planKey, done.row.basePriceSnapshot, w.atStripe()]).toEqual([
        "SCALE",
        499,
        49900,
      ]);
      expect(done.row.downgradeToPlanKey).toBeNull();
    },
  );

  it.each([false, true])(
    "an old row with no plan key keeps its move on a same-package pick (switch on: %s)",
    async (hook) => {
      const w = world({ ...trial, plan: "GROWTH", sub: { externalPayment: false, planKey: null } });
      await open["a same-package pick"](w);
      const done = await completeFromPage(w, { hook });
      expect([done.row.planKey, done.row.downgradeToPlanKey]).toEqual(["GROWTH", "STARTER"]);
    },
  );
});

describe("O. keep and cancel while a payment is finishing", () => {
  it.each(["resume", "cancel"] as const)(
    "%s: the card a payment stored during the save goes back to today's price",
    async (door) => {
      const w = world({ now: "2027-01-20T15:00:00.000Z", move: FEB1, stripeCents: 9900 });
      w.card.state.metadata.scheduledPrice = "GROWTH:9900";
      // the completion commits after the row was read and before the save
      (w.prisma.tenantSubscription as any).update = async ({ data }: any) =>
        Object.assign(w.db.subs[0], { stripeSubId: "sub_1", externalPayment: false }, data);
      await w.mutations[door]("t1");
      expect(w.atStripe()).toBe(19900);
    },
  );

  it.each(["resume", "cancel"] as const)(
    "%s with no card: nothing at Stripe, nothing flagged",
    async (door) => {
      const w = world({ now: "2027-01-20T15:00:00.000Z", move: FEB1 });
      await w.mutations[door]("t1");
      expect([w.card.getSubscription.mock.calls, w.card.updateSubscription.mock.calls]).toEqual([
        [],
        [],
      ]);
      expect(w.db.audits).toEqual([]);
    },
  );
});
