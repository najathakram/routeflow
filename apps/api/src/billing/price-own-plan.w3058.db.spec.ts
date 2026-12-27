/**
 * W-3058, against real Postgres: a special price counts only on the plan it was set for. A trial on Growth ($249) holding
 * $100 that picks Scale pays Scale's list price on every number, and gets its $100 back when it picks Growth again.
 *
 * Real: the Billing page's routes, the back office's plan and price saves, the nightly job, every price, lock and row, and
 * Stripe's messages through `handleWebhookEvent`. Stand-in: Stripe itself (stateful, so what the card is billed can be read)
 * and the mail transport. Throwaway `qa-*` tenants only.
 */
import { randomUUID } from "crypto";
import { toCents } from "@routeflow/pricing";
import { PrismaClient, TenantClass, TenantStatus, UserRole } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { Pool } from "pg";
import { _resetLockPoolForTests } from "../common/db-locks";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { PlatformAdminService } from "../platform-admin/platform-admin.service";
import { StaffRefundService } from "../platform-admin/staff-refund.service";
import { dropPublishedCatalog, ensurePublishedCatalog } from "../testing/ensure-published-catalog";
import { fakeStripeSubscription } from "../testing/fake-stripe-subscription";
import { strictFake } from "../testing/strict-fake";
import { BillingCronService } from "./billing-cron.service";
import { BillingEventService } from "./billing-event.service";
import { BillingNotificationService } from "./billing-notification.service";
import { BillingService } from "./billing.service";
import { EntitlementsService } from "./entitlements.service";
import { MrrService } from "./mrr.service";
import { usd } from "./payment-due-notice";
import { PayRequestService } from "./pay-request.service";
import { PlanCatalogService } from "./plan-catalog.service";
import { PlatformPricingService } from "./platform-pricing.service";
import { ProrationService } from "./proration.service";
import { ScheduledPriceChangeService } from "./scheduled-price-change";
import { SettingsBillingController } from "./settings-billing.controller";
import { SubscriptionBillingExtras } from "./subscription-billing-extras";
import { SubscriptionMutationService } from "./subscription-mutation.service";
import { SubscriptionService } from "./subscription.service";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const SPEC = "price-own-plan.w3058.db.spec.ts";
const NOW = "2026-12-20T15:00:00.000Z";
const TRIAL_END = "2026-12-31T21:26:00.000Z";
const FIRST_CHARGE = "2027-01-01T12:00:00.000Z";
const STARTER = 99;
const GROWTH = 249;
const SCALE = 499;
const ALL_IN = 399;
const SPECIAL = 100;

describeDb("W-3058: a special price counts only on its own plan (real Postgres)", () => {
  let pool: Pool;
  let prisma: PrismaClient;
  let createdCatalogId: string | undefined;
  let otherCatalogs: string[] = [];
  const run = randomUUID().slice(0, 8);
  const tenantIds: string[] = [];
  let seq = 0;

  const misses: string[] = [];
  const pages = new Map<string, any>();
  const cards = new Map<string, any>();
  let mails: Array<{ to: string; subject: string; text: string }>;
  let mailDown = false;
  let mailHeld = false;
  let cardFirst: boolean;
  let billing: BillingService;
  let mutations: SubscriptionMutationService;
  let pricing: PlatformPricingService;
  let api: SettingsBillingController;
  let admin: PlatformAdminService;
  let cron: BillingCronService;
  let scheduled: ScheduledPriceChangeService;
  let extras: SubscriptionBillingExtras;
  let requests: PayRequestService;

  beforeAll(async () => {
    pool = new Pool({ connectionString: requireLocalDatabaseUrl() });
    prisma = new PrismaClient({ adapter: new PrismaPg(pool) } as any);
    (prisma as any).forSystem = (_reason: string, fn: (db: unknown) => unknown) => fn(prisma);
    // These rows name exact figures: a catalog an earlier spec left published steps aside until this one is done.
    const published = await prisma.planVersion.findMany({ where: { status: "PUBLISHED" } });
    otherCatalogs = published.map((v) => v.id);
    await prisma.planVersion.updateMany({
      where: { id: { in: otherCatalogs } },
      data: { status: "SUPERSEDED" },
    });
    createdCatalogId = await ensurePublishedCatalog(
      prisma,
      {
        plans: [
          { planKey: "STARTER", name: "Starter", monthlyPrice: STARTER },
          { planKey: "GROWTH", name: "Growth", monthlyPrice: GROWTH },
          { planKey: "SCALE", name: "Scale", monthlyPrice: SCALE },
          { planKey: "ALL_IN", name: "All-in", monthlyPrice: ALL_IN },
        ],
        addons: [],
      },
      SPEC,
    );
    await prisma.planDefinition.create({
      data: {
        planVersionId: createdCatalogId as string,
        planKey: "ENTERPRISE",
        name: "Enterprise",
        monthlyPrice: null,
        isCustom: true,
        featureFlags: [],
      } as any,
    });
    // On sale, but published without a price.
    await prisma.planDefinition.create({
      data: {
        planVersionId: createdCatalogId as string,
        planKey: "CORE",
        name: "Core",
        monthlyPrice: null,
        featureFlags: [],
      } as any,
    });
  });

  beforeEach(() => {
    jest.useFakeTimers({
      now: new Date(NOW),
      doNotFake: ["nextTick", "setImmediate", "setTimeout", "setInterval"],
    });
    cardFirst = false;
    mailDown = false;
    mailHeld = false;
    misses.length = 0;
    mails = [];
    pages.clear();
    cards.clear();
    const stripe: any = strictFake(
      {
        isConfigured: true,
        getSubscription: jest.fn(async (id: string) => {
          const { fake, ...facts } = cards.get(id);
          return { ...(await fake.getSubscription()), ...facts };
        }),
        retrieveSubscriptionWithDiscounts: jest.fn(async (id: string, o?: any) => {
          const sub = structuredClone(await stripe.getSubscription(id));
          // an add-on's name tag is on its product, which Stripe sends only when asked
          if (!o?.expand?.includes("items.data.price.product"))
            for (const { price } of sub.items.data)
              price.product = price.product?.id ?? price.product;
          return sub;
        }),
        updateSubscription: jest.fn(async (id: string, params: any, opts: any) => {
          const { cancel_at_period_end = cards.get(id).cancel_at_period_end } = params;
          const { fake, ...facts } = Object.assign(cards.get(id), { cancel_at_period_end });
          return { ...(await fake.updateSubscription(id, params, opts ?? {})), ...facts };
        }),
        cancelSubscription: jest.fn(async () => ({})),
        // Stripe's own sum of the next bill, with the prices it is asked to assume
        previewNextInvoice: jest.fn(async (id: string, assume: any[] = []) => ({
          amount_due: cards.get(id).fake.state.items.reduce((sum: number, item: any) => {
            const other = assume.find((a) => a.id === item.id);
            return sum + (other?.price_data ?? item.price).unit_amount;
          }, 0),
        })),
        getDefaultCardSummary: jest.fn(async () => ({ brand: "visa", last4: "4242" })),
        listOpenCustomerInvoices: jest.fn(async () => ({ rows: [], hasMore: false })),
        client: {
          checkout: {
            sessions: {
              list: jest.fn(async ({ customer }: any) => ({
                has_more: false,
                data: [...pages.values()].filter((p) => p.customer === customer),
              })),
              expire: jest.fn(async (id: string) =>
                Object.assign(pages.get(id), { status: "expired" }),
              ),
              create: jest.fn(async (p: any) => {
                const id = `cs_w3058_${run}_${seq}_${pages.size}`;
                const created = Math.floor(Date.now() / 1000);
                const url = `https://pay.example.test/${id}`;
                pages.set(id, { ...p, id, status: "open", url, created });
                return pages.get(id);
              }),
            },
          },
          products: {
            retrieve: jest.fn(async (id: string) => ({ id, active: true })),
            create: jest.fn(async ({ name }: any) => ({ id: `prod_${name}` })),
            update: jest.fn(async (id: string) => ({ id })),
          },
          customers: { retrieve: jest.fn(async (id: string) => ({ id })) },
        },
      },
      "stripe",
      misses,
    );
    const db = prisma as any;
    const none = undefined as any;
    const noop: any = { invalidate: jest.fn() };
    const events = new BillingEventService(db);
    const catalog = new PlanCatalogService(db);
    const planTransition: any = {
      isEnabled: async () => false,
      prepare: async () => ({ enabled: false, planAllows: null }),
      onPlanChange: async () => ({ action: "none" }),
      transactionOptions: () => undefined,
      invalidateCaches: () => undefined,
    };
    const overrides: any = { allActive: async () => new Map(), activeFor: async () => null };
    const proration = new ProrationService(db, catalog);
    pricing = new PlatformPricingService(db, catalog, stripe);
    extras = new SubscriptionBillingExtras(db, stripe, none, pricing);
    // a new resolver for each read: its 30 s cache would hide a write made straight to the row
    const view = {
      getSubscription: (id: string) =>
        new SubscriptionService(
          db,
          catalog,
          new EntitlementsService(db, catalog, overrides),
          {} as any,
          none,
          none,
          none,
          none,
          pricing,
        ).getSubscription(id),
    } as any;
    const flag: any = {
      isEnabled: async () => cardFirst,
      read: async () => (cardFirst ? "on" : "off"),
    };
    const notifications = new BillingNotificationService(db, {
      sendPlatform: async (m: any) => {
        if (mailDown) return { delivered: false };
        if (mailHeld) return { delivered: false, holdCode: "MAIL_WALL_HELD" };
        if (m.tenantId === tenantIds.at(-1)) mails.push(m);
        return { delivered: true };
      },
    } as any);
    scheduled = new ScheduledPriceChangeService(db, stripe, catalog);
    mutations = new SubscriptionMutationService(
      db,
      catalog,
      proration,
      view,
      noop,
      events,
      noop,
      stripe,
      notifications,
      planTransition,
      scheduled,
    );
    (mutations as any).cardFirst = flag;
    billing = new BillingService(
      db,
      stripe,
      { send: jest.fn(async () => ({})) } as any,
      noop,
      events,
      pricing,
      notifications,
      planTransition,
      mutations,
      scheduled,
      none,
      none,
      none,
      catalog,
    );
    jest.spyOn(billing as any, "syncCoupon").mockResolvedValue(undefined); // its own specs
    api = new SettingsBillingController(view, proration, mutations, billing, {} as any, flag);
    admin = new PlatformAdminService(
      db,
      none, // jwtService
      none, // config
      none, // emailService
      billing,
      pricing,
      catalog,
      proration,
      noop, // entitlementsService
      events,
      none, // meterService
      noop, // tenantStatusGuard
      { log: jest.fn().mockResolvedValue(undefined) } as any,
      new MrrService(db),
      none, // tenantMirror
      none, // featureOverrides
      planTransition,
      stripe,
      scheduled,
      none, // dunning
      none, // mutations
      extras,
      notifications,
    );
    // Paid by hand: the card's first charge is the day the paid time ends.
    const paymentDue: any = {
      noticeFacts: async (id: string) => {
        const { periodEnd } = await row(id);
        const facts = { due: false, cardNeeded: true, chargeStartsOn: periodEnd };
        return { anchorAt: periodEnd, view: facts };
      },
    };
    const authority: any = { invalidate: () => undefined };
    requests = new PayRequestService(
      db,
      view,
      paymentDue,
      billing,
      pricing,
      notifications,
      authority,
    );
    cron = new BillingCronService(
      db,
      events,
      noop,
      noop,
      catalog,
      none,
      notifications,
      planTransition,
      stripe,
      scheduled,
      none,
      mutations,
      view,
    );
  });

  afterEach(() => {
    jest.useRealTimers();
    expect(misses).toEqual([]);
  });

  afterAll(async () => {
    const where = { tenantId: { in: tenantIds } };
    await prisma.auditLog.deleteMany({ where });
    await prisma.billingEvent.deleteMany({ where });
    await prisma.billingNotificationLog.deleteMany({ where });
    await prisma.tenantConfig.deleteMany({ where });
    await prisma.tenantSubscription.deleteMany({ where });
    await prisma.user.deleteMany({ where });
    await prisma.tenant.deleteMany({ where: { id: { in: tenantIds } } });
    await dropPublishedCatalog(prisma, createdCatalogId);
    await prisma.planVersion.updateMany({
      where: { id: { in: otherCatalogs } },
      data: { status: "PUBLISHED" },
    });
    await _resetLockPoolForTests();
    await prisma.$disconnect();
    await pool.end();
  });

  interface Start {
    plan?: string;
    monthly?: number | null;
    annual?: number | null;
    status?: TenantStatus;
    sub?: Record<string, unknown>;
  }
  /** A trial on Growth with a special price of $100, unless told otherwise. */
  async function business(o: Start = {}) {
    seq += 1;
    const slug = assertTestTenant(`qa-w3058-${run}-${seq}`, SPEC);
    const { id } = await prisma.tenant.create({
      data: {
        slug,
        name: slug,
        class: TenantClass.PRODUCTION,
        status: o.status ?? TenantStatus.TRIAL,
        readOnlyReason: o.status === "READ_ONLY" ? "trial_expired" : null,
        trialEndsAt: new Date(o.status === "READ_ONLY" ? "2026-12-10T12:00:00.000Z" : TRIAL_END),
      },
    });
    tenantIds.push(id);
    await prisma.tenantConfig.create({
      data: { tenantId: id, timezone: "America/Chicago" } as any,
    });
    await prisma.user.create({
      data: {
        tenantId: id,
        username: "acme-admin",
        email: `${slug}@example.test`,
        role: UserRole.TENANT_ADMIN,
        status: "ACTIVE",
      } as any,
    });
    await prisma.tenantSubscription.create({
      data: {
        tenantId: id,
        planKey: o.plan ?? "GROWTH",
        priceOverrideMonthly: o.monthly === undefined ? SPECIAL : o.monthly,
        priceOverrideAnnual: o.annual ?? null,
        stripeCustomerId: `cus_w3058_${run}_${seq}`,
        ...o.sub,
      } as any,
    });
    return id;
  }
  const user = (tenantId: string) =>
    ({ tenantId, sub: "u-admin", role: UserRole.TENANT_ADMIN }) as any;
  const row = async (id: string): Promise<any> =>
    prisma.tenantSubscription.findUniqueOrThrow({ where: { tenantId: id } });
  const page = async (id: string): Promise<any> => api.getSubscription(user(id));
  const quote = async (id: string, planKey: string) =>
    (await api.quote(user(id), { planKey, cycle: "MONTHLY" } as any)) as any;
  const pick = (id: string, planKey: string) =>
    api.subscribe(user(id), { planKey, cycle: "MONTHLY" } as any);
  /** The payment page as the browser opens it: the terms on the screen, copied. */
  const openPage = async (id: string) => {
    const p = (await page(id)).selfPay;
    const shown = {
      monthly: p.monthly,
      firstFullChargeAt: p.firstFullChargeAt && new Date(p.firstFullChargeAt).toISOString(),
      checkoutLines: p.checkoutLines,
      ...(p.chargesToday != null ? { chargesToday: p.chargesToday } : {}),
    };
    await api.createCheckout(user(id), { shown } as any);
    return [...pages.values()].at(-1);
  };
  /** The person finishes the page and Stripe says so; the card is then billed what the page asked for. */
  const pay = async (p: any) => {
    const sub = `sub_${p.id}`;
    const { trial_end, billing_cycle_anchor } = p.subscription_data;
    const fake = fakeStripeSubscription(
      [
        {
          id: "si_base",
          quantity: 1,
          current_period_start: p.created,
          current_period_end: trial_end ?? billing_cycle_anchor,
          price: { ...p.line_items[0].price_data },
        },
      ],
      trial_end ? "trialing" : "active",
      ["starter", "growth", "scale", "all_in", "enterprise", "core"].map((k) => ({
        id: `rf_plan_${k}`,
        name: k,
        active: true,
      })),
    );
    const card = {
      fake,
      id: sub,
      customer: p.customer,
      trial_end,
      start_date: p.created,
      cancel_at_period_end: false,
      discounts: [] as any[],
    };
    cards.set(sub, card);
    Object.assign(p, {
      status: "complete",
      subscription: sub,
      payment_status: trial_end ? "no_payment_required" : "paid",
    });
    await billing.handleWebhookEvent({
      id: `evt_${p.id}`,
      type: "checkout.session.completed",
      data: { object: p },
    } as any);
    return card;
  };
  const billedCents = (card: any) => card.fake.amountOf("si_base");
  /** The card's first charge is paid and the free days are over. */
  const firstChargePaid = async (id: string, card: any) => {
    jest.setSystemTime(new Date("2027-01-05T15:00:00.000Z"));
    card.fake.state.status = "active";
    const periodStart = new Date("2027-01-01T12:00:00.000Z");
    const periodEnd = new Date("2027-02-01T12:00:00.000Z");
    Object.assign(card.fake.state.items[0], {
      current_period_start: periodStart.getTime() / 1000,
      current_period_end: periodEnd.getTime() / 1000,
    });
    await prisma.tenantSubscription.update({
      where: { tenantId: id },
      data: { periodStart, periodEnd },
    });
  };
  /** What Stripe adds to the bill for the price it was just sent: its own sum, from its own item. */
  const stripeCharges = (card: any, fromCents: number) => {
    const { current_period_start: start, current_period_end: end } = card.fake.state.items[0];
    const sent = card.fake.updateSubscription.mock.calls.at(-1)[1];
    if (sent.proration_behavior !== "create_prorations") return 0;
    const left = (end - Date.now() / 1000) / (end - start);
    const { unit_amount } = sent.items[0].price_data;
    return (Math.round(unit_amount * left) - Math.round(fromCents * left)) / 100;
  };
  const mark = async (id: string) => (await row(id)).priceOverridePlanKey;
  const booked = async (id: string) => Number((await row(id)).basePriceSnapshot);
  const save = (id: string, dto: Record<string, unknown>) =>
    admin.updateTenantPriceOverride(id, dto as any, null);

  describe("the free trial", () => {
    it("Growth $249 with a special $100, picks Scale $499: every number is $499", async () => {
      const id = await business();
      await pick(id, "SCALE");
      const { selfPay, monthlyPrice } = await page(id);
      const p = await openPage(id);
      expect({
        booked: await booked(id),
        plan: monthlyPrice,
        monthly: selfPay.monthly,
        total: selfPay.checkoutTotal,
        firstCharge: p.line_items[0].price_data.unit_amount,
      }).toEqual({
        booked: SCALE,
        plan: SCALE,
        monthly: SCALE,
        total: SCALE,
        firstCharge: SCALE * 100,
      });
    });

    it("the quote says what this business pays: the list price elsewhere, $100 on the plan the price is for", async () => {
      const id = await business();
      expect((await quote(id, "SCALE")).change).toMatchObject({
        ownPrice: null,
        fromPlanKey: "GROWTH",
      });
      expect((await quote(id, "GROWTH")).change.ownPrice).toBe(SPECIAL);
      expect((await page(id)).ownPrice).toEqual({ planKey: "GROWTH", monthly: 100, annual: 1000 });
      await pick(id, "SCALE");
      expect((await quote(id, "GROWTH")).change.ownPrice).toBe(SPECIAL);
      expect((await quote(id, "SCALE")).change.ownPrice).toBeNull();
      expect(await page(id)).toMatchObject({
        monthlyPrice: SCALE,
        ownPrice: { planKey: "GROWTH", monthly: 100, annual: 1000 },
      });
    });

    it("Growth, Scale, All-in, Growth: each plan at its list price, and $100 again at the end", async () => {
      const id = await business();
      const seen: unknown[] = [];
      for (const k of ["SCALE", "ALL_IN", "GROWTH", "SCALE", "GROWTH"]) {
        await pick(id, k);
        const { selfPay } = await page(id);
        const p = await openPage(id);
        const cents = p.line_items[0].price_data.unit_amount;
        seen.push([k, await booked(id), selfPay.monthly, cents, await mark(id)]);
      }
      expect(seen).toEqual([
        ["SCALE", SCALE, SCALE, SCALE * 100, "GROWTH"],
        ["ALL_IN", ALL_IN, ALL_IN, ALL_IN * 100, "GROWTH"],
        ["GROWTH", SPECIAL, SPECIAL, SPECIAL * 100, "GROWTH"],
        ["SCALE", SCALE, SCALE, SCALE * 100, "GROWTH"],
        ["GROWTH", SPECIAL, SPECIAL, SPECIAL * 100, "GROWTH"],
      ]);
    });

    it("the same plan picked again, or its yearly cycle: no plan is named", async () => {
      const id = await business();
      await pick(id, "GROWTH");
      expect(await mark(id)).toBeNull();
      await api
        .subscribe(user(id), { planKey: "GROWTH", cycle: "ANNUAL" } as any)
        .catch(() => null);
      expect(await mark(id)).toBeNull();
    });

    it("a yearly-only special price follows the same rule, and picking back brings it back", async () => {
      const id = await business({ monthly: null, annual: 900 });
      await pick(id, "SCALE");
      expect(await mark(id)).toBe("GROWTH");
      expect(await page(id)).toMatchObject({ monthlyPrice: SCALE, annualPrice: null });
      await pick(id, "GROWTH");
      expect(await page(id)).toMatchObject({ monthlyPrice: GROWTH, annualPrice: 900 });
    });

    it("a price set under a plan's old name counts under its new one", async () => {
      const id = await business({ plan: "TEAM" });
      await pick(id, "SCALE");
      expect(await booked(id)).toBe(SCALE);
      await pick(id, "GROWTH");
      expect(await booked(id)).toBe(SPECIAL);
    });

    it("Enterprise at $100, picks Growth, and picks Enterprise back by itself", async () => {
      const id = await business({ plan: "ENTERPRISE" });
      await pick(id, "GROWTH");
      expect(await booked(id)).toBe(GROWTH);
      const back = await quote(id, "ENTERPRISE");
      expect(back.change).toMatchObject({ ownPrice: SPECIAL });
      await pick(id, "ENTERPRISE");
      expect([await booked(id), (await page(id)).selfPay.monthly]).toEqual([SPECIAL, SPECIAL]);
    });

    it("picks a plan with no list price: not refused, and booked at its $100", async () => {
      const id = await business();
      expect((await quote(id, "CORE")).change.ownPrice).toBe(SPECIAL);
      await pick(id, "CORE");
      expect([(await row(id)).planKey, await booked(id)]).toEqual(["CORE", SPECIAL]);
    });

    it.each([
      ["saved for Enterprise", 1250, "ENTERPRISE"],
      ["kept for Growth", SPECIAL, "GROWTH"],
      ["none", null, null],
    ])(
      "a business on Enterprise, special price %s: its page, the card and the quotes",
      async (_n, monthly, plan) => {
        const id = await business({ plan: "ENTERPRISE", monthly: null });
        if (plan)
          await prisma.tenantSubscription.update({
            where: { tenantId: id },
            data: { priceOverrideMonthly: monthly, priceOverridePlanKey: plan },
          });
        const here = plan === "ENTERPRISE" ? monthly : null;
        const own = plan && { planKey: plan, monthly, annual: plan === "GROWTH" ? 1000 : 12500 };
        expect(await page(id)).toMatchObject({ isCustom: true, monthlyPrice: here, ownPrice: own });
        expect(await admin.getTenantPricing(id)).toMatchObject({
          planKey: "ENTERPRISE",
          resolvable: here !== null,
          monthly: here,
          override: { monthly: here },
          setAside: plan === "GROWTH" ? { planKey: "GROWTH", monthly } : null,
        });
        expect((await quote(id, "GROWTH")).change.ownPrice).toBe(
          plan === "GROWTH" ? monthly : null,
        );
      },
    );

    it("Enterprise stays closed to a business whose special price is for another plan", async () => {
      const id = await business();
      await expect(pick(id, "ENTERPRISE")).rejects.toMatchObject({ status: 400 });
      expect((await row(id)).planKey).toBe("GROWTH");
    });

    it("a business already on Scale with a price from before: its price counts where it is, until it moves", async () => {
      const id = await business({ plan: "SCALE" });
      expect((await page(id)).selfPay.monthly).toBe(SPECIAL);
      await pick(id, "GROWTH");
      expect([await booked(id), await mark(id)]).toEqual([GROWTH, "SCALE"]);
    });
  });

  describe("the card is saved in the free days", () => {
    const withCard = async (o: Start = {}) => {
      const id = await business(o);
      const card = await pay(await openPage(id));
      return { id, card };
    };

    it("pays on Scale: booked and billed $499 straight after the write, and a sync sends nothing more", async () => {
      const id = await business();
      await pick(id, "SCALE");
      const card = await pay(await openPage(id));
      expect([await booked(id), billedCents(card)]).toEqual([SCALE, SCALE * 100]);
      const sent = card.fake.updateSubscription.mock.calls.length;
      await billing.syncStripeSubscriptionPrice(id);
      expect(card.fake.updateSubscription.mock.calls).toHaveLength(sent);
      expect([await booked(id), billedCents(card)]).toEqual([SCALE, SCALE * 100]);
    });

    it("moves up: the card is set to Scale's list price with nothing charged today, and back at $100 for Growth", async () => {
      const { id, card } = await withCard();
      expect(billedCents(card)).toBe(SPECIAL * 100);
      const up = (await quote(id, "SCALE")).change;
      expect(up).toMatchObject({ action: "UPGRADE", proratedNow: 0, ownPrice: null });
      expect(up.warning).toBeUndefined();
      const res: any = await api.upgrade(user(id), { planKey: "SCALE" } as any);
      expect(res.note).toBeUndefined();
      expect([await booked(id), billedCents(card), await mark(id)]).toEqual([
        SCALE,
        SCALE * 100,
        "GROWTH",
      ]);
      expect(card.fake.updateSubscription.mock.calls.at(-1)?.[1].proration_behavior).toBe("none");
      // and back: scheduled for the renewal, at its own price
      const down = (await quote(id, "GROWTH")).change;
      expect(down).toMatchObject({ action: "DOWNGRADE", ownPrice: SPECIAL });
      expect(down.warning).toBeUndefined();
      await api.downgrade(user(id), { targetPlanKey: "GROWTH" } as any);
      expect(mails.at(-1)?.text).toContain("$100.00");
      jest.setSystemTime(new Date("2026-12-31T18:00:00.000Z"));
      await scheduled.applyDue();
      expect(billedCents(card)).toBe(SPECIAL * 100);
      jest.setSystemTime(new Date("2027-01-02T02:00:00.000Z"));
      await prisma.tenant.update({ where: { id }, data: { status: "ACTIVE" } });
      await cron.applyScheduledDowngrades();
      expect([(await row(id)).planKey, await booked(id)]).toEqual(["GROWTH", SPECIAL]);
    });

    it("moves down: the notice, the card and the nightly job all say Growth's list price", async () => {
      const { id, card } = await withCard({ plan: "SCALE" });
      await api.downgrade(user(id), { targetPlanKey: "GROWTH" } as any);
      expect(mails.at(-1)?.text).toContain("$249.00");
      expect(await mark(id)).toBe("SCALE");
      // the plan it is still on keeps its price until then
      expect((await page(id)).monthlyPrice).toBe(SPECIAL);
      jest.setSystemTime(new Date("2026-12-31T18:00:00.000Z"));
      await scheduled.applyDue();
      expect(billedCents(card)).toBe(GROWTH * 100);
      jest.setSystemTime(new Date("2027-01-02T02:00:00.000Z"));
      await prisma.tenant.update({ where: { id }, data: { status: "ACTIVE" } });
      await cron.applyScheduledDowngrades();
      expect([(await row(id)).planKey, await booked(id), billedCents(card)]).toEqual([
        "GROWTH",
        GROWTH,
        GROWTH * 100,
      ]);
    });

    it("moves down, the lower price reaches the card, and the person keeps the plan: the card is back at $100", async () => {
      const { id, card } = await withCard({ plan: "SCALE" });
      await api.downgrade(user(id), { targetPlanKey: "GROWTH" } as any);
      jest.setSystemTime(new Date("2026-12-31T18:00:00.000Z"));
      await scheduled.applyDue();
      expect(billedCents(card)).toBe(GROWTH * 100);
      await api.resume(user(id));
      expect([billedCents(card), (await page(id)).monthlyPrice]).toEqual([SPECIAL * 100, SPECIAL]);
    });

    it("scheduled in the free days and asked again after the first charge: the price is still for Scale", async () => {
      const { id, card } = await withCard({ plan: "SCALE" });
      await api.downgrade(user(id), { targetPlanKey: "GROWTH" } as any);
      await prisma.tenant.update({ where: { id }, data: { status: "ACTIVE" } });
      await firstChargePaid(id, card);
      await api.downgrade(user(id), { targetPlanKey: "GROWTH" } as any);
      expect(await mark(id)).toBe("SCALE");
    });
  });

  describe("when something goes wrong", () => {
    it("two tabs pick at the same moment: the plan that won is booked at its own price", async () => {
      const id = await business();
      await Promise.allSettled([pick(id, "SCALE"), pick(id, "ALL_IN"), pick(id, "SCALE")]);
      const { planKey } = await row(id);
      expect([await booked(id), await mark(id)]).toEqual([
        planKey === "SCALE" ? SCALE : ALL_IN,
        "GROWTH",
      ]);
      await pick(id, "GROWTH");
      expect(await booked(id)).toBe(SPECIAL);
    });

    it("Stripe is down during a move with a card: plan, price and mark stay as they were", async () => {
      const id = await business();
      const card = await pay(await openPage(id));
      card.fake.updateSubscription.mockRejectedValue(new Error("stripe is down"));
      await expect(api.upgrade(user(id), { planKey: "SCALE" } as any)).rejects.toBeDefined();
      expect([(await row(id)).planKey, await mark(id), billedCents(card)]).toEqual([
        "GROWTH",
        null,
        SPECIAL * 100,
      ]);
    });

    it("a price saved for Scale while its payment page is open closes that page", async () => {
      cardFirst = true;
      const id = await business({ status: "READ_ONLY" });
      await api.createCheckout(user(id), { planKey: "SCALE" } as any);
      const p = [...pages.values()].at(-1);
      await admin.updateTenantPriceOverride(
        id,
        { monthly: 400, annual: null, planKey: "SCALE" } as any,
        null,
      );
      expect(p.status).toBe("expired");
      expect((await quote(id, "SCALE")).change).toMatchObject({ monthly: 400, ownPrice: 400 });
    });

    it("cancelled and resumed on Scale: still Scale's list price, and Growth is still $100", async () => {
      const id = await business();
      await pick(id, "SCALE");
      const card = await pay(await openPage(id));
      await api.cancel(user(id));
      await api.resume(user(id));
      expect([await booked(id), await mark(id), billedCents(card)]).toEqual([
        SCALE,
        "GROWTH",
        SCALE * 100,
      ]);
    });
  });

  describe("a business that already pays its special price", () => {
    const paying = async (o: Start = {}, pays = SPECIAL) => {
      const id = await business(o);
      const card = await pay(await openPage(id));
      await prisma.tenant.update({ where: { id }, data: { status: "ACTIVE" } });
      await firstChargePaid(id, card);
      expect([await booked(id), billedCents(card)]).toEqual([pays, pays * 100]);
      return { id, card };
    };
    /** The renewal of February 1: the price reaches the card the day before, the plan the night after. */
    const renew = async () => {
      jest.setSystemTime(new Date("2027-01-31T18:00:00.000Z"));
      await scheduled.applyDue();
      jest.setSystemTime(new Date("2027-02-02T02:00:00.000Z"));
      await cron.applyScheduledDowngrades();
    };

    it("moves up to Scale: shown $499 and the part due today, and Stripe charges that to the cent", async () => {
      const { id, card } = await paying();
      const { change } = await quote(id, "SCALE");
      // $399 more a month, for the 26.875 of 31 days left
      expect(change).toMatchObject({ action: "UPGRADE", ownPrice: null, proratedNow: 345.91 });
      expect(change.warning).toBeUndefined();
      const res: any = await api.upgrade(user(id), { planKey: "SCALE" } as any);
      expect(res.proratedNow).toBe(345.91);
      expect(res.note).toBeUndefined();
      expect(stripeCharges(card, SPECIAL * 100)).toBe(345.91);
      expect([await booked(id), billedCents(card), await mark(id)]).toEqual([
        SCALE,
        SCALE * 100,
        "GROWTH",
      ]);
      const moved = await prisma.billingEvent.findFirstOrThrow({
        where: { tenantId: id, type: "plan.changed" },
        orderBy: { createdAt: "desc" },
      });
      expect(Number(moved.amountDelta)).toBe(SCALE - SPECIAL);
    });

    it("Growth, Scale, Growth: back on its own plan it is shown and billed $100, from the renewal", async () => {
      const { id, card } = await paying();
      await api.upgrade(user(id), { planKey: "SCALE" } as any);
      const { change } = await quote(id, "GROWTH");
      expect(change).toMatchObject({ action: "DOWNGRADE", ownPrice: SPECIAL, proratedNow: null });
      expect(change.warning).toBeUndefined();
      const sent = card.fake.updateSubscription.mock.calls.length;
      await api.downgrade(user(id), { targetPlanKey: "GROWTH" } as any);
      expect(card.fake.updateSubscription.mock.calls).toHaveLength(sent);
      expect(mails.at(-1)?.text).toContain("$100.00");
      await renew();
      expect(card.fake.updateSubscription.mock.calls.at(-1)?.[1].proration_behavior).toBe("none");
      expect([(await row(id)).planKey, await booked(id), billedCents(card)]).toEqual([
        "GROWTH",
        SPECIAL,
        SPECIAL * 100,
      ]);
      // and up once more: the list price again
      await api.upgrade(user(id), { planKey: "SCALE" } as any);
      expect([await booked(id), billedCents(card)]).toEqual([SCALE, SCALE * 100]);
    });

    it("moves down: nothing today, the lower plan's list price from the renewal", async () => {
      const { id, card } = await paying({ plan: "SCALE" });
      const { change } = await quote(id, "GROWTH");
      expect(change).toMatchObject({ action: "DOWNGRADE", ownPrice: null, proratedNow: null });
      expect(change.warning).toBeUndefined();
      const sent = card.fake.updateSubscription.mock.calls.length;
      await api.downgrade(user(id), { targetPlanKey: "GROWTH" } as any);
      expect(card.fake.updateSubscription.mock.calls).toHaveLength(sent);
      expect(mails.at(-1)?.text).toContain("$249.00");
      expect((await page(id)).monthlyPrice).toBe(SPECIAL);
      await renew();
      expect([(await row(id)).planKey, await booked(id), billedCents(card)]).toEqual([
        "GROWTH",
        GROWTH,
        GROWTH * 100,
      ]);
    });

    it("moves down and keeps its plan after all: $100 again, on the page and on the card", async () => {
      const { id, card } = await paying({ plan: "SCALE" });
      await api.downgrade(user(id), { targetPlanKey: "GROWTH" } as any);
      jest.setSystemTime(new Date("2027-01-31T18:00:00.000Z"));
      await scheduled.applyDue();
      expect(billedCents(card)).toBe(GROWTH * 100);
      expect((await quote(id, "SCALE")).change).toMatchObject({
        action: "KEEP_CURRENT",
        ownPrice: SPECIAL,
      });
      await api.resume(user(id));
      expect([billedCents(card), (await page(id)).monthlyPrice, await booked(id)]).toEqual([
        SPECIAL * 100,
        SPECIAL,
        SPECIAL,
      ]);
    });

    it("moves up to where it pays less: $0 is shown and Stripe neither charges nor gives back", async () => {
      const { id, card } = await paying({ plan: "SCALE" });
      await api.downgrade(user(id), { targetPlanKey: "GROWTH" } as any);
      await renew();
      // a new month, $249 paid
      Object.assign(card.fake.state.items[0], {
        current_period_start: Date.parse("2027-02-01T12:00:00.000Z") / 1000,
        current_period_end: Date.parse("2027-03-01T12:00:00.000Z") / 1000,
      });
      await prisma.tenantSubscription.update({
        where: { tenantId: id },
        data: {
          periodStart: new Date("2027-02-01T12:00:00.000Z"),
          periodEnd: new Date("2027-03-01T12:00:00.000Z"),
        },
      });
      expect((await quote(id, "SCALE")).change).toMatchObject({
        action: "UPGRADE",
        ownPrice: SPECIAL,
        proratedNow: 0,
      });
      const res: any = await api.upgrade(user(id), { planKey: "SCALE" } as any);
      expect([res.proratedNow, stripeCharges(card, GROWTH * 100)]).toEqual([0, 0]);
      expect([await booked(id), billedCents(card)]).toEqual([SPECIAL, SPECIAL * 100]);
    });

    it("moves down to a plan with no list price: not refused and never $0, it keeps paying $100", async () => {
      const { id, card } = await paying();
      expect((await quote(id, "CORE")).change).toMatchObject({
        action: "DOWNGRADE",
        ownPrice: SPECIAL,
      });
      await api.downgrade(user(id), { targetPlanKey: "CORE" } as any);
      await renew();
      expect([(await row(id)).planKey, await booked(id), billedCents(card)]).toEqual([
        "CORE",
        SPECIAL,
        SPECIAL * 100,
      ]);
      expect((await page(id)).monthlyPrice).toBe(SPECIAL);
    });

    it("moves up to a plan with no list price: $0 due and it keeps paying $100", async () => {
      const { id, card } = await paying({ plan: "STARTER" });
      expect((await quote(id, "CORE")).change).toMatchObject({ proratedNow: 0, ownPrice: SPECIAL });
      await api.upgrade(user(id), { planKey: "CORE" } as any);
      expect([(await row(id)).planKey, await booked(id), billedCents(card)]).toEqual([
        "CORE",
        SPECIAL,
        SPECIAL * 100,
      ]);
    });

    it("the lower plan's list price is gone by the day it moves: it keeps paying $100, never $0", async () => {
      const { id, card } = await paying();
      await api.downgrade(user(id), { targetPlanKey: "STARTER" } as any);
      const starter = { planVersionId: createdCatalogId, planKey: "STARTER" };
      await prisma.planDefinition.updateMany({ where: starter, data: { monthlyPrice: null } });
      try {
        await renew();
        expect([(await row(id)).planKey, await booked(id), billedCents(card)]).toEqual([
          "STARTER",
          SPECIAL,
          SPECIAL * 100,
        ]);
        expect((await page(id)).monthlyPrice).toBe(SPECIAL);
      } finally {
        await prisma.planDefinition.updateMany({ where: starter, data: { monthlyPrice: STARTER } });
      }
    });

    it("the platform admin schedules a move down: $100 goes along on the day it runs", async () => {
      const { id, card } = await paying({ plan: "SCALE" });
      await admin.updatePlan(id, { plan: "GROWTH", reason: "asked by phone" } as any, null as any);
      expect((await row(id)).downgradeToPlanKey).toBe("GROWTH");
      await renew();
      expect([(await row(id)).planKey, await booked(id), billedCents(card)]).toEqual([
        "GROWTH",
        SPECIAL,
        SPECIAL * 100,
      ]);
    });

    it("the platform admin moves it to Scale: $100 goes along, as decided", async () => {
      const { id, card } = await paying();
      await admin.updatePlan(id, { plan: "SCALE", reason: "asked by phone" } as any, null as any);
      expect([await booked(id), billedCents(card), await mark(id)]).toEqual([
        SPECIAL,
        SPECIAL * 100,
        null,
      ]);
    });

    describe("a price saved, or a list price gone, while a move is waiting", () => {
      /** The plan, and the one figure its page, its booked price and its card say. */
      const pays = async (id: string, card: any) => ({
        plan: (await row(id)).planKey,
        page: (await page(id)).monthlyPrice,
        booked: await booked(id),
        card: billedCents(card) / 100,
      });
      const all = (plan: string, price: number) => ({
        plan,
        page: price,
        booked: price,
        card: price,
      });
      /** Two saves never share an instant: the last price told is read from the record, in its order. */
      const tick = () => jest.setSystemTime(Date.now() + 1000);
      /** The business schedules it itself: the quote and the mail say `price`. */
      const moves = async (
        id: string,
        to: string,
        price: number,
        special: number | null = null,
      ) => {
        const { change } = await quote(id, to);
        expect(change).toMatchObject({ action: "DOWNGRADE", ownPrice: special });
        tick();
        await api.downgrade(user(id), { targetPlanKey: to } as any);
        tick();
        expect(mails.at(-1)?.text).toContain(`$${price}.00`);
      };
      const adminMoves = (id: string, plan: string) => {
        tick();
        return admin.updatePlan(id, { plan, reason: "asked by phone" } as any, null as any);
      };
      /** A new month on the plan it moved to. */
      const nextMonth = async (id: string, card: any) => {
        const [periodStart, periodEnd] = ["2027-02-01T12:00:00.000Z", "2027-03-01T12:00:00.000Z"];
        Object.assign(card.fake.state.items[0], {
          current_period_start: Date.parse(periodStart) / 1000,
          current_period_end: Date.parse(periodEnd) / 1000,
        });
        await prisma.tenantSubscription.update({
          where: { tenantId: id },
          data: { periodStart: new Date(periodStart), periodEnd: new Date(periodEnd) },
        });
      };
      const renewMarch = async () => {
        jest.setSystemTime(new Date("2027-02-28T18:00:00.000Z"));
        await scheduled.applyDue();
        jest.setSystemTime(new Date("2027-03-02T02:00:00.000Z"));
        await cron.applyScheduledDowngrades();
      };
      const withoutStarterPrice = async (run: () => Promise<void>) => {
        const where = { planVersionId: createdCatalogId, planKey: "STARTER" };
        await prisma.planDefinition.updateMany({ where, data: { monthlyPrice: null } });
        try {
          await run();
        } finally {
          await prisma.planDefinition.updateMany({ where, data: { monthlyPrice: STARTER } });
        }
      };

      it.each([
        ["changed", 400, 420],
        ["given for the first time", null, 400],
      ])(
        "its own move waits and Scale's price is %s: Growth at $249, as mailed",
        async (_n, had, given) => {
          const { id, card } = await paying({ plan: "SCALE", monthly: had }, had ?? SCALE);
          await moves(id, "GROWTH", GROWTH);
          await save(id, { monthly: given, annual: null, planKey: "SCALE" });
          expect(await pays(id, card)).toEqual(all("SCALE", given));
          await renew();
          expect(await pays(id, card)).toEqual(all("GROWTH", GROWTH));
        },
      );

      it("its own move waits, Scale's price is removed and given again: Growth at $249, as mailed", async () => {
        const { id, card } = await paying({ plan: "SCALE" });
        await moves(id, "GROWTH", GROWTH);
        await save(id, { monthly: null, annual: null, planKey: "SCALE" });
        expect(await pays(id, card)).toEqual(all("SCALE", SCALE));
        await save(id, { monthly: 400, annual: null, planKey: "SCALE" });
        await renew();
        expect(await pays(id, card)).toEqual(all("GROWTH", GROWTH));
      });

      it("the platform admin schedules its waiting move again, then gives a first price: $400 goes along", async () => {
        const { id, card } = await paying({ plan: "SCALE", monthly: null }, SCALE);
        await moves(id, "GROWTH", GROWTH);
        await adminMoves(id, "GROWTH");
        await save(id, { monthly: 400, annual: null, planKey: "SCALE" });
        await renew();
        expect(await pays(id, card)).toEqual(all("GROWTH", 400));
      });

      it("the platform admin schedules a move with no price, then gives one: $400 goes along, as before", async () => {
        const { id, card } = await paying({ plan: "SCALE", monthly: null }, SCALE);
        await adminMoves(id, "GROWTH");
        await save(id, { monthly: 400, annual: null, planKey: "SCALE" });
        await renew();
        expect(await pays(id, card)).toEqual(all("GROWTH", 400));
      });

      it.each([
        ["with no price", null, SCALE],
        ["its $100 kept for Scale", SPECIAL, SPECIAL],
      ])(
        "a second move of its own, %s, then Growth's first price: Starter at $99, as mailed",
        async (_n, had, paid) => {
          const { id, card } = await paying({ plan: "SCALE", monthly: had }, paid);
          await moves(id, "GROWTH", GROWTH);
          await renew();
          await nextMonth(id, card);
          await moves(id, "STARTER", STARTER);
          await save(id, { monthly: 200, annual: null, planKey: "GROWTH" });
          expect(await pays(id, card)).toEqual(all("GROWTH", 200));
          await renewMarch();
          expect(await pays(id, card)).toEqual(all("STARTER", STARTER));
        },
      );

      it("on Scale at $499, $100 kept for Growth: Core has no list price, so $100 goes along on the day, not before", async () => {
        const { id, card } = await paying();
        await api.upgrade(user(id), { planKey: "SCALE" } as any);
        await moves(id, "CORE", SPECIAL, SPECIAL);
        expect(await pays(id, card)).toEqual(all("SCALE", SCALE));
        await api.resume(user(id));
        await billing.syncStripeSubscriptionPrice(id);
        expect(await pays(id, card)).toEqual(all("SCALE", SCALE));
        await moves(id, "CORE", SPECIAL, SPECIAL);
        await renew();
        expect(await pays(id, card)).toEqual(all("CORE", SPECIAL));
      });

      it("the same, scheduled by the platform admin: still $499 on Scale until the day", async () => {
        const { id, card } = await paying();
        await api.upgrade(user(id), { planKey: "SCALE" } as any);
        await adminMoves(id, "CORE");
        await billing.syncStripeSubscriptionPrice(id);
        expect(await pays(id, card)).toEqual(all("SCALE", SCALE));
        await renew();
        expect(await pays(id, card)).toEqual(all("CORE", SPECIAL));
      });

      it("Starter's list price goes while its own move waits: a price is saved, and $120 goes along", async () => {
        const { id, card } = await paying();
        await moves(id, "STARTER", STARTER);
        await withoutStarterPrice(async () => {
          await save(id, { monthly: 120, annual: null, planKey: "GROWTH" });
          expect(await pays(id, card)).toEqual(all("GROWTH", 120));
          const move = await pricing.scheduledPrice(id, new Date("2027-02-01T12:00:00.000Z"));
          expect(move).toMatchObject({ planKey: "STARTER", monthly: 120 });
          await renew();
          expect(await pays(id, card)).toEqual(all("STARTER", 120));
        });
      });

      it("Starter's list price goes while its own move waits: it still moves up to Scale, at $499", async () => {
        const { id, card } = await paying();
        await moves(id, "STARTER", STARTER);
        await withoutStarterPrice(async () => {
          await api.upgrade(user(id), { planKey: "SCALE" } as any);
          expect(await pays(id, card)).toEqual(all("SCALE", SCALE));
        });
      });

      describe("the figure of February 1, in every text", () => {
        const priceMails = () =>
          mails.filter((m) => m.subject.includes("price is changing")).map((m) => m.text);
        const says = (due: number, day = "February 1", price = "monthly") =>
          expect.stringContaining(
            `\nFrom ${day}, 2027 your ${price} price is ${usd(toCents(due))}.`,
          );
        const PART_MONTH = "Your next invoice includes a part-month difference.";
        const today = (now: number, price = "monthly") =>
          expect.stringMatching(
            new RegExp(`\\nYour ${price} price is \\${usd(toCents(now))} now\\.\\s+${PART_MONTH}`),
          );
        /** The whole statement: one sentence when both prices are the same. */
        const both = (now: number, due?: number, day = "February 1") =>
          expect.stringContaining(
            `\nYour monthly price is ${usd(toCents(now))} now.` +
              (due ? ` From ${day}, 2027 it's ${usd(toCents(due))}.` : ""),
          );
        /** Rows as they were written before W-3090. */
        const ofBefore = async (id: string) => {
          for (const event of await prisma.billingEvent.findMany({ where: { tenantId: id } })) {
            const { monthly: _m, before: _b, partMonth: _p, ...payload } = event.payload as any;
            await prisma.billingEvent.update({ where: { id: event.id }, data: { payload } });
          }
        };
        const keptMails = () =>
          mails.flatMap(
            (m) => m.text.match(/You keep \w+\. From .* a (month|year)[^.]*\./)?.[0] ?? [],
          );
        const keeps = (name: string, price: string) =>
          `You keep ${name}. From February 1 it is ${price}.`;
        const CHARGED = "Your card is charged the new price automatically.";
        const BEFORE_COUPON = "That is the price before your coupon.";
        const nextCharge = async (id: string) =>
          (await extras.read(id, await row(id))).nextCharge?.amount;
        const adminReads = async (id: string) => ((await admin.getTenantPricing(id)) as any).moves;

        it.each([
          ["changed", 420],
          ["removed", null],
        ])("its own move waits and Scale's price is %s: no price mail", async (_n, given) => {
          const { id, card } = await paying({ plan: "SCALE", monthly: 400 }, 400);
          await moves(id, "GROWTH", GROWTH);
          await save(id, { monthly: given, annual: null, planKey: "SCALE" });
          expect(priceMails()).toEqual([]);
          expect(await nextCharge(id)).toBe(GROWTH);
          expect(await adminReads(id)).toEqual({
            planKey: "GROWTH",
            planName: "Growth",
            day: "February 1",
            monthly: GROWTH,
          });
          await renew();
          expect(await pays(id, card)).toEqual(all("GROWTH", GROWTH));
        });

        it("$100 kept for Growth, the platform admin schedules Starter, Scale's first price: Starter at $99, mailed once", async () => {
          const { id, card } = await paying();
          await api.upgrade(user(id), { planKey: "SCALE" } as any);
          await adminMoves(id, "STARTER");
          await save(id, { monthly: 400, annual: null, planKey: "SCALE" });
          expect(priceMails()).toEqual([says(STARTER)]);
          await renew();
          expect(await pays(id, card)).toEqual(all("STARTER", STARTER));
        });

        it("a price saved for Growth while Growth waits: the mail says $200, and $200 is charged", async () => {
          const { id, card } = await paying({ plan: "SCALE", monthly: null }, SCALE);
          await moves(id, "GROWTH", GROWTH);
          await save(id, { monthly: 200, annual: null, planKey: "GROWTH" });
          expect(priceMails()).toEqual([says(200)]);
          expect([await nextCharge(id), await pays(id, card)]).toEqual([200, all("SCALE", SCALE)]);
          await renew();
          expect(await pays(id, card)).toEqual(all("GROWTH", 200));
        });

        it("the platform admin's own move takes the price along: the mail says $420, and $420 is charged", async () => {
          const { id, card } = await paying({ plan: "SCALE", monthly: 400 }, 400);
          await adminMoves(id, "GROWTH");
          expect(await adminReads(id)).toBeNull();
          await save(id, { monthly: 420, annual: null, planKey: "SCALE" });
          expect(priceMails()).toEqual([says(420)]);
          expect(await nextCharge(id)).toBe(420);
          await api.resume(user(id));
          expect(priceMails()).toHaveLength(1);
          expect(await pays(id, card)).toEqual(all("SCALE", 420));
        });

        it.each([
          ["schedules the same move", "GROWTH"],
          ["keeps it on Scale", "SCALE"],
        ])(
          "its own move was mailed at $249, then the platform admin %s: $400, and a mail says so",
          async (_n, plan) => {
            const { id, card } = await paying({ plan: "SCALE", monthly: 400 }, 400);
            await moves(id, "GROWTH", GROWTH);
            await adminMoves(id, plan);
            expect(priceMails()).toEqual([says(400)]);
            await adminMoves(id, plan);
            expect(priceMails()).toHaveLength(1);
            await renew();
            expect(await pays(id, card)).toEqual(all(plan, 400));
          },
        );

        it.each([
          ["keeps it on Scale", "SCALE", SCALE],
          ["moves it to Starter", "STARTER", STARTER],
        ])(
          "its own move was mailed at $100, the platform admin schedules the same, then %s: a mail says so",
          async (_n, plan, due) => {
            const { id, card } = await paying();
            await api.upgrade(user(id), { planKey: "SCALE" } as any);
            await moves(id, "GROWTH", SPECIAL, SPECIAL);
            jest.setSystemTime(new Date("2027-01-06T15:00:00.000Z"));
            await adminMoves(id, "GROWTH");
            expect(priceMails()).toEqual([]);
            jest.setSystemTime(new Date("2027-01-07T15:00:00.000Z"));
            await adminMoves(id, plan);
            expect(priceMails()).toEqual([says(due)]);
            await renew();
            expect(await pays(id, card)).toEqual(all(plan, due));
          },
        );

        it("mailed $249, then $499, a price of $300 saved for Growth: its own move there is mailed again, at $300", async () => {
          const { id, card } = await paying({ plan: "SCALE", monthly: null }, SCALE);
          await moves(id, "GROWTH", GROWTH);
          await adminMoves(id, "SCALE");
          expect(priceMails()).toEqual([says(SCALE)]);
          await save(id, { monthly: 300, annual: null, planKey: "GROWTH" });
          await moves(id, "GROWTH", 300, 300); // reads the last mail
          await renew();
          expect(await pays(id, card)).toEqual(all("GROWTH", 300));
        });

        it("mailed $99, then $100 when the platform admin took the move over: its own move again is mailed at $99", async () => {
          const { id, card } = await paying();
          await moves(id, "STARTER", STARTER);
          await adminMoves(id, "STARTER");
          expect(priceMails()).toEqual([says(SPECIAL)]);
          const sent = mails.length;
          await moves(id, "STARTER", STARTER);
          expect(mails).toHaveLength(sent + 1);
          await renew();
          expect(await pays(id, card)).toEqual(all("STARTER", STARTER));
        });

        it.each([
          ["a waiting move", (id: string) => moves(id, "GROWTH", GROWTH)],
          ["a cancellation", (id: string) => api.cancel(user(id))],
        ])(
          "a coupon covers everything and it undoes %s: no figure on the page, the mail says 'before your coupon'",
          async (_n, arm) => {
            const { id } = await paying({ plan: "SCALE", monthly: null }, SCALE);
            await arm(id);
            await prisma.tenantSubscription.update({
              where: { tenantId: id },
              data: { couponFull: true },
            });
            const { change } = await quote(id, "SCALE");
            await api.resume(user(id));
            expect(keptMails()).toEqual([keeps("Scale", "$499.00 a month before your coupon")]);
            expect(change).toMatchObject({ action: "KEEP_CURRENT", keepsRenewalAt: null });
            expect(await row(id)).toMatchObject({
              downgradeToPlanKey: null,
              cancelAtPeriodEnd: false,
            });
            expect((await page(id)).couponCoversAll).toBe(true); // the billing banner reads it
          },
        );

        it("a coupon covers everything and the platform admin takes its move over: $400, charged once the coupon goes", async () => {
          const { id, card } = await paying({ plan: "SCALE", monthly: 400 }, 400);
          const coupon = (couponFull: boolean) =>
            prisma.tenantSubscription.update({ where: { tenantId: id }, data: { couponFull } });
          await moves(id, "GROWTH", GROWTH);
          await coupon(true);
          await adminMoves(id, "GROWTH");
          expect(priceMails()).toEqual([says(400)]);
          expect(priceMails()[0]).toContain(BEFORE_COUPON);
          await coupon(false);
          await renew();
          expect(await pays(id, card)).toEqual(all("GROWTH", 400));
        });

        it.each<[string, number | null, (id: string) => Promise<unknown>]>([
          ["picked Starter, $200 was saved for Growth", 200, (id) => moves(id, "STARTER", STARTER)],
          ["picked Starter", null, (id) => moves(id, "STARTER", STARTER)],
          ["cancelled, $200 was saved for Growth", 200, (id) => api.cancel(user(id))],
        ])(
          "told $249 for Growth, it %s: its move to Growth is mailed again",
          async (_n, saved, between) => {
            const { id, card } = await paying({ plan: "SCALE", monthly: null }, SCALE);
            await moves(id, "GROWTH", GROWTH);
            await between(id);
            if (saved) await save(id, { monthly: saved, annual: null, planKey: "GROWTH" });
            const sent = mails.length;
            await moves(id, "GROWTH", saved ?? GROWTH, saved);
            expect(mails).toHaveLength(sent + 1);
            await api.downgrade(user(id), { targetPlanKey: "GROWTH" } as any); // the same one again: no mail
            expect(mails).toHaveLength(sent + 1);
            await renew();
            expect(await pays(id, card)).toEqual(all("GROWTH", saved ?? GROWTH));
          },
        );

        it("told $99 for Starter, it moves up, $50 saved for Starter: its move to Starter is mailed at $50", async () => {
          const { id, card } = await paying({ monthly: null }, GROWTH);
          await moves(id, "STARTER", STARTER);
          await api.upgrade(user(id), { planKey: "SCALE" } as any);
          await save(id, { monthly: 50, annual: null, planKey: "STARTER" });
          await moves(id, "STARTER", 50, 50);
          await renew();
          expect(await pays(id, card)).toEqual(all("STARTER", 50));
        });

        it.each([
          ["$100, kept for Growth", SPECIAL],
          ["the list price", GROWTH],
        ])(
          "it keeps Scale at $499, then the platform admin schedules Growth at %s: a mail says so",
          async (_n, due) => {
            const special = due === SPECIAL;
            const { id, card } = special
              ? await paying()
              : await paying({ plan: "SCALE", monthly: null }, SCALE);
            if (special) await api.upgrade(user(id), { planKey: "SCALE" } as any);
            await moves(id, "GROWTH", due, special ? SPECIAL : null);
            await api.resume(user(id));
            expect(keptMails()).toEqual([keeps("Scale", "$499.00 a month")]);
            await adminMoves(id, "GROWTH");
            expect(priceMails()).toEqual([says(due)]);
            await renew();
            expect(await pays(id, card)).toEqual(all("GROWTH", due));
          },
        );

        it("it keeps Growth at $249, the platform admin schedules Starter and undoes it: each change is told", async () => {
          const { id, card } = await paying({ monthly: null }, GROWTH);
          await moves(id, "STARTER", STARTER);
          await api.resume(user(id));
          jest.setSystemTime(new Date("2027-01-06T15:00:00.000Z"));
          await adminMoves(id, "STARTER");
          expect(priceMails()).toEqual([says(STARTER)]);
          jest.setSystemTime(new Date("2027-01-07T15:00:00.000Z"));
          await adminMoves(id, "GROWTH");
          expect(priceMails()).toEqual([says(STARTER), says(GROWTH)]);
          await renew();
          expect(await pays(id, card)).toEqual(all("GROWTH", GROWTH));
        });

        it.each([
          ["at the list price: one mail", null, SCALE],
          ["and the special price goes along: no mail", 240, 240],
        ])(
          "it keeps Growth, then the platform admin moves it up to Scale at once, %s",
          async (_n, monthly, due) => {
            const { id, card } = await paying({ monthly }, monthly ?? GROWTH);
            await moves(id, "STARTER", STARTER);
            await api.resume(user(id));
            const sent = mails.length;
            await adminMoves(id, "SCALE");
            await adminMoves(id, "SCALE");
            expect(priceMails()).toEqual(monthly ? [] : [today(SCALE)]);
            const sentTo = card.fake.updateSubscription.mock.calls.at(-1)?.[1];
            expect(sentTo?.proration_behavior).toBe(monthly ? undefined : "create_prorations");
            expect(mails).toHaveLength(sent + (monthly ? 0 : 1));
            await renew();
            expect(await pays(id, card)).toEqual(all("SCALE", due));
          },
        );

        it("with a $15 add-on the mail names the plan's price, and the next charge both", async () => {
          const { id, card } = await paying({ plan: "SCALE", monthly: null }, SCALE);
          card.fake.state.items.push({
            id: "si_extra",
            quantity: 1,
            price: { unit_amount: 1500, currency: "usd", recurring: { interval: "month" } },
          });
          await api.cancel(user(id));
          await api.resume(user(id));
          expect(keptMails()).toEqual([keeps("Scale", "$499.00 a month")]);
          expect(await nextCharge(id)).toBe(SCALE + 15);
        });

        it("a list-price business: its move scheduled again by the platform admin changes nothing, no mail", async () => {
          const { id } = await paying({ plan: "SCALE", monthly: null }, SCALE);
          expect(await nextCharge(id)).toBe(SCALE);
          await moves(id, "GROWTH", GROWTH);
          expect(await nextCharge(id)).toBe(GROWTH);
          jest.setSystemTime(new Date("2027-01-06T15:00:00.000Z"));
          await adminMoves(id, "GROWTH");
          expect(priceMails()).toEqual([]);
          await adminMoves(id, "STARTER");
          expect(priceMails()).toEqual([says(STARTER)]);
          expect(await nextCharge(id)).toBe(STARTER);
          await api.resume(user(id));
          expect(await nextCharge(id)).toBe(SCALE);
        });

        it.each([
          ["keeps its plan", false],
          ["cancels, then keeps its plan", true],
        ])(
          "$420 saved while its own move waits, then it %s: one mail says what it pays from then on",
          async (_n, cancels) => {
            const { id, card } = await paying({ plan: "SCALE", monthly: 400 }, 400);
            await moves(id, "GROWTH", GROWTH);
            jest.setSystemTime(new Date("2027-01-06T15:00:00.000Z"));
            await save(id, { monthly: 410, annual: null, planKey: "SCALE" });
            jest.setSystemTime(new Date("2027-01-07T15:00:00.000Z"));
            await save(id, { monthly: 420, annual: null, planKey: "SCALE" });
            jest.setSystemTime(new Date("2027-01-31T18:00:00.000Z"));
            await scheduled.applyDue();
            expect(billedCents(card)).toBe(GROWTH * 100);
            if (cancels) await api.cancel(user(id));
            expect(keptMails()).toEqual([]);
            await api.resume(user(id));
            expect(keptMails()).toEqual([keeps("Scale", "$420.00 a month")]);
            await api.resume(user(id)); // nothing is armed any more
            expect(keptMails()).toHaveLength(1);
            expect(priceMails()).toEqual([]);
            expect([await nextCharge(id), await pays(id, card)]).toEqual([420, all("SCALE", 420)]);
          },
        );

        it.each([
          ["a special price", 1200, 1200, "$1,200.00"],
          ["the list price", null, SCALE, "$499.00"],
        ])("it keeps its plan at %s, unchanged: the same mail", async (_n, monthly, due, says) => {
          const { id } = await paying({ plan: "SCALE", monthly }, due);
          await moves(id, "GROWTH", GROWTH);
          await api.resume(user(id));
          expect(keptMails()).toEqual([keeps("Scale", `${says} a month`)]);
          expect(priceMails()).toEqual([]);
        });

        it("the mail fails: the plan is kept all the same", async () => {
          const { id, card } = await paying({ plan: "SCALE", monthly: 400 }, 400);
          await moves(id, "GROWTH", GROWTH);
          const failing = jest
            .spyOn(BillingNotificationService.prototype, "notifyPlanKept")
            .mockRejectedValueOnce(new Error("mail down"));
          expect((await api.resume(user(id))).downgradeToPlanKey).toBeNull();
          expect(failing).toHaveBeenCalledTimes(1);
          failing.mockRestore();
          expect(await pays(id, card)).toEqual(all("SCALE", 400));
        });

        it("a price saved in the last hour before the renewal: the card stays on Starter's $99, as mailed", async () => {
          const { id, card } = await paying();
          await moves(id, "STARTER", STARTER);
          jest.setSystemTime(new Date("2027-02-01T11:00:00.000Z"));
          await scheduled.applyDue();
          jest.setSystemTime(new Date("2027-02-01T11:30:00.000Z"));
          await save(id, { monthly: 150, annual: null, planKey: "GROWTH" });
          expect(billedCents(card)).toBe(STARTER * 100);
          jest.setSystemTime(new Date("2027-02-02T02:00:00.000Z"));
          await cron.applyScheduledDowngrades();
          expect(await pays(id, card)).toEqual(all("STARTER", STARTER));
        });

        it.each(["2027-01-30T13:00:00.000Z", "2027-01-31T18:00:00.000Z"])(
          "$99 is on the card and Starter's list price goes (%s): the upgrade is charged as quoted, a kept plan is $240",
          async (at) => {
            for (const upgrades of [true, false]) {
              const { id, card } = await paying({ monthly: 240 }, 240);
              await moves(id, "STARTER", STARTER);
              jest.setSystemTime(new Date(at));
              await scheduled.applyDue();
              expect(billedCents(card)).toBe(STARTER * 100);
              await withoutStarterPrice(async () => {
                if (!upgrades) {
                  await api.resume(user(id));
                  expect(await pays(id, card)).toEqual(all("GROWTH", 240));
                  return;
                }
                const quoted = (await quote(id, "SCALE")).change.proratedNow;
                await api.upgrade(user(id), { planKey: "SCALE" } as any);
                const [, sent] = card.fake.updateSubscription.mock.calls.at(-2)!;
                expect(sent.items[0].price_data.unit_amount).toBe(24000); // put back first, then prorated
                expect(Math.abs(stripeCharges(card, 24000) - quoted)).toBeLessThan(0.011);
                expect(await pays(id, card)).toEqual(all("SCALE", SCALE));
              });
              jest.setSystemTime(new Date(NOW));
            }
          },
        );

        it("billed by the year: the card keeps today's plan's yearly price, and every text says that one", async () => {
          const { id, card } = await paying({ plan: "SCALE", monthly: 400, annual: 4000 }, 400);
          await prisma.tenantSubscription.update({
            where: { tenantId: id },
            data: { cycle: "ANNUAL", billingInterval: "year" },
          });
          Object.assign(card.fake.state.items[0].price, {
            unit_amount: 400000,
            recurring: { interval: "year" },
          });
          await api.downgrade(user(id), { targetPlanKey: "GROWTH" } as any);
          tick();
          expect(await adminReads(id)).toBeNull();
          await save(id, { monthly: 420, annual: 4200, planKey: "SCALE" });
          expect(priceMails()).toEqual([says(4200, "February 1", "yearly")]);
          jest.setSystemTime(new Date("2027-01-31T18:00:00.000Z"));
          await scheduled.applyDue();
          expect([await nextCharge(id), billedCents(card)]).toEqual([4200, 420000]);
        });

        describe("W-3090: the back office moves the plan of a business that made no move itself", () => {
          const later = (day: number) =>
            jest.setSystemTime(new Date(`2027-01-${String(day).padStart(2, "0")}T15:00:00.000Z`));
          const patch = (id: string, data: Record<string, unknown>) =>
            prisma.tenantSubscription.update({ where: { tenantId: id }, data });

          it("scheduled, saved again, altered, cleared: one true mail for each change", async () => {
            const { id, card } = await paying({ plan: "SCALE", monthly: null }, SCALE);
            await adminMoves(id, "GROWTH");
            expect(priceMails()).toEqual([says(GROWTH)]);
            expect(priceMails()[0]).toContain(CHARGED);
            later(6);
            await adminMoves(id, "GROWTH");
            expect(priceMails()).toHaveLength(1);
            later(7);
            await adminMoves(id, "STARTER");
            later(8);
            await adminMoves(id, "SCALE");
            later(9);
            await adminMoves(id, "SCALE");
            expect(priceMails()).toEqual([says(GROWTH), says(STARTER), says(SCALE)]);
            await renew();
            expect(await pays(id, card)).toEqual(all("SCALE", SCALE));
          });

          it("moved up at once, saved twice, and back: today with a part-month difference, then February 1", async () => {
            const { id, card } = await paying({ monthly: null }, GROWTH);
            await adminMoves(id, "SCALE");
            later(6);
            await adminMoves(id, "SCALE");
            expect(priceMails()).toEqual([today(SCALE)]);
            later(7);
            await adminMoves(id, "GROWTH");
            expect(priceMails()).toEqual([today(SCALE), says(GROWTH)]);
            await renew();
            expect(await pays(id, card)).toEqual(all("GROWTH", GROWTH));
          });

          it("the special price goes along, now or on the day: no mail", async () => {
            const { id } = await paying();
            await adminMoves(id, "SCALE");
            later(6);
            await adminMoves(id, "STARTER");
            expect(priceMails()).toEqual([]);
          });

          it("moved up at once while its own move to Starter waits: $499 now, as Stripe is told", async () => {
            const { id, card } = await paying({ monthly: null }, GROWTH);
            await moves(id, "STARTER", STARTER);
            later(6);
            await adminMoves(id, "SCALE");
            expect(priceMails()).toEqual([today(SCALE)]);
            const sent = card.fake.updateSubscription.mock.calls.at(-1)?.[1];
            expect(sent.proration_behavior).toBe("create_prorations");
            await renew();
            expect(await pays(id, card)).toEqual(all("SCALE", SCALE));
          });

          it("the same, and its $240 goes along: it was told $99, so February 1 is mailed", async () => {
            const { id, card } = await paying({ monthly: 240 }, 240);
            await moves(id, "STARTER", STARTER);
            later(6);
            await adminMoves(id, "SCALE");
            expect(priceMails()).toEqual([says(240)]);
            await renew();
            expect(await pays(id, card)).toEqual(all("SCALE", 240));
          });

          it("past due at Stripe: nothing is prorated, so the mail says February 1", async () => {
            const { id, card } = await paying({ monthly: null }, GROWTH);
            card.fake.state.status = "past_due";
            await adminMoves(id, "SCALE");
            expect(priceMails()).toEqual([says(SCALE)]);
            expect(card.fake.updateSubscription.mock.calls.at(-1)?.[1].proration_behavior).toBe(
              "none",
            );
          });

          it("a card saved in the free days: the first charge of January 1 is the one that changes", async () => {
            const id = await business({ monthly: null });
            await pay(await openPage(id));
            await adminMoves(id, "SCALE");
            expect(priceMails()).toEqual([says(SCALE, "January 1")]);
          });

          it.each([
            ["pays by hand", { externalPayment: true }],
            ["has no card", { stripeSubId: null }],
          ])("it %s: no mail, now or on the day", async (_n, how) => {
            const { id } = await paying({ monthly: null }, GROWTH);
            await patch(id, how);
            await adminMoves(id, "STARTER");
            later(6);
            await adminMoves(id, "SCALE");
            expect(priceMails()).toEqual([]);
          });

          it("a trial without a card: no mail", async () => {
            const id = await business({ monthly: null });
            await adminMoves(id, "SCALE");
            expect(priceMails()).toEqual([]);
          });

          it("billed by the year: a scheduled move changes no charge, a move at once names the yearly price", async () => {
            const { id, card } = await paying({ monthly: null }, GROWTH);
            await patch(id, { cycle: "ANNUAL", billingInterval: "year" });
            const price = { unit_amount: GROWTH * 1000, recurring: { interval: "year" } };
            Object.assign(card.fake.state.items[0].price, price);
            await adminMoves(id, "STARTER");
            expect(priceMails()).toEqual([]);
            later(6);
            await adminMoves(id, "SCALE");
            expect(priceMails()).toEqual([today(4990, "yearly")]);
            expect(billedCents(card)).toBe(SCALE * 1000);
          });

          describe("a move the platform admin scheduled before this change, never mailed", () => {
            const unmailed = async () => {
              const made = await paying({ plan: "SCALE", monthly: null }, SCALE);
              await adminMoves(made.id, "GROWTH");
              await prisma.billingNotificationLog.deleteMany({
                where: { tenantId: made.id, milestone: "FEE_CHANGED" },
              });
              await ofBefore(made.id);
              mails.length = 0;
              later(6);
              return made;
            };
            it.each<[string, string, unknown[]]>([
              ["cleared: what it was told is not known, so told now", "SCALE", [both(SCALE)]],
              ["altered", "STARTER", [both(SCALE, STARTER)]],
              ["saved again: told now", "GROWTH", [both(SCALE, GROWTH)]],
            ])("%s", async (_n, plan, told) => {
              const { id } = await unmailed();
              await adminMoves(id, plan);
              expect(priceMails()).toEqual(told);
              later(7);
              await adminMoves(id, plan);
              expect(priceMails()).toHaveLength(told.length);
            });
          });

          it("its own plan saved again after the list price rose: the card is sent nothing, no mail", async () => {
            const { id, card } = await paying({ monthly: null }, GROWTH);
            const where = { planVersionId: createdCatalogId, planKey: "GROWTH" };
            const old = await prisma.planVersion.create({
              data: { version: 900000 + Math.floor(Math.random() * 1e8), status: "SUPERSEDED" },
            });
            const def = await prisma.planDefinition.findFirstOrThrow({ where });
            const { id: _id, ...rest } = def as any;
            await prisma.planDefinition.create({
              data: { ...rest, planVersionId: old.id, monthlyPrice: 199 },
            });
            await patch(id, { planVersionId: old.id });
            const sent = card.fake.updateSubscription.mock.calls.length;
            await adminMoves(id, "GROWTH");
            await dropPublishedCatalog(prisma, old.id); // the save moved it to the list on sale
            expect(card.fake.updateSubscription.mock.calls).toHaveLength(sent);
            expect(priceMails()).toEqual([]);
          });

          it("the mail fails: the move is saved all the same", async () => {
            const { id } = await paying({ plan: "SCALE", monthly: null }, SCALE);
            const failing = jest
              .spyOn(BillingNotificationService.prototype, "notifyFeeChanged")
              .mockRejectedValueOnce(new Error("mail down"));
            await adminMoves(id, "GROWTH");
            expect(failing).toHaveBeenCalledTimes(1);
            failing.mockRestore();
            expect((await row(id)).downgradeToPlanKey).toBe("GROWTH");
          });

          // Stripe's figures of 12-25: the 50% business is charged $210, the 100% one $0, the ended one $100.
          it.each<[string, Record<string, unknown>, boolean]>([
            ["50%, no end", { couponId: "half" }, true],
            ["100%, no end", { couponId: "full", couponFull: true }, true],
            ["on the items only", { couponFull: true }, true],
            [
              "ends after the day",
              { couponId: "half", couponEndsAt: "2027-03-01T00:00:00Z" },
              true,
            ],
            [
              "100%, ends before the day",
              { couponId: "full", couponFull: true, couponEndsAt: "2027-01-31T00:00:00Z" },
              false,
            ],
            [
              "ends as the day starts",
              { couponId: "half", couponEndsAt: "2027-02-01T12:00:00Z" },
              false,
            ],
          ])(
            "a coupon (%s): the take-over mail and the keep mail are true",
            async (_n, coupon, counts) => {
              const { id } = await paying({ plan: "SCALE", monthly: 420 }, 420);
              await moves(id, "GROWTH", GROWTH);
              const end = coupon.couponEndsAt && new Date(coupon.couponEndsAt as string);
              await patch(id, { ...coupon, ...(end ? { couponEndsAt: end } : {}) });
              await adminMoves(id, "GROWTH");
              expect(priceMails()).toEqual([says(420)]);
              expect(priceMails()[0]).toContain(counts ? BEFORE_COUPON : CHARGED);
              expect(priceMails()[0]).not.toContain(counts ? CHARGED : BEFORE_COUPON);
              await api.resume(user(id));
              expect(keptMails()).toEqual([
                keeps("Scale", `$420.00 a month${counts ? " before your coupon" : ""}`),
              ]);
            },
          );

          it("a coupon and a move at once: the price before the coupon, and the part-month difference", async () => {
            const { id } = await paying({ monthly: null }, GROWTH);
            await patch(id, { couponId: "half" });
            await adminMoves(id, "SCALE");
            expect(priceMails()).toEqual([
              expect.stringMatching(
                /Your monthly price is \$499\.00 now\. That is the price before your coupon\.\s+Your next invoice includes a part-month/,
              ),
            ]);
          });

          const down = async (save: () => Promise<unknown>) => {
            mailDown = true;
            await save().finally(() => (mailDown = false));
          };
          /** Stripe's next answer to the mail's read does not come. */
          const noRead = () =>
            (admin as any).stripe.retrieveSubscriptionWithDiscounts.mockRejectedValueOnce(
              new Error("timed out"),
            );
          const slowRead = () => {
            const { stripe } = admin as any;
            stripe.retrieveSubscriptionWithDiscounts.mockImplementation(async (id: string) => {
              await new Promise((r) => setTimeout(r, 4000));
              return stripe.getSubscription(id);
            });
          };
          const price = (monthly: number) => ({ monthly, annual: null });
          const quiet = (id: string, planKey: string, monthly: number | null) =>
            save(id, { monthly, annual: null, planKey, notify: false });
          /** The list price while `run` runs; no card on that plan here, so nothing is sent to Stripe. */
          const list = (planKey: string, monthlyPrice: number) =>
            prisma.planDefinition.updateMany({
              where: { planVersionId: createdCatalogId, planKey },
              data: { monthlyPrice },
            });

          describe("last told comes from the record", () => {
            it.each<[string, (id: string) => Promise<unknown>]>([
              ["$200 saved for Growth without a mail", (id) => quiet(id, "GROWTH", 200)],
              ["Growth's list price is $279 now", () => list("GROWTH", 279)],
            ])("mailed $249, then %s, then cleared: $499 is told", async (_n, changes) => {
              const { id, card } = await paying({ plan: "SCALE", monthly: null }, SCALE);
              await adminMoves(id, "GROWTH");
              later(6);
              try {
                await changes(id);
                later(7);
                mails.length = 0;
                await adminMoves(id, "SCALE");
                expect(priceMails()).toEqual([says(SCALE)]);
                expect(billedCents(card)).toBe(SCALE * 100);
              } finally {
                await list("GROWTH", GROWTH);
              }
            });

            it("scheduled, cleared, scheduled again with the mail down, saved again: mailed", async () => {
              const { id } = await paying({ plan: "SCALE", monthly: null }, SCALE);
              await adminMoves(id, "GROWTH");
              later(6);
              await adminMoves(id, "SCALE");
              later(7);
              await down(() => adminMoves(id, "GROWTH"));
              later(8);
              mails.length = 0;
              await adminMoves(id, "GROWTH");
              expect(priceMails()).toEqual([says(GROWTH)]);
            });

            it("cleared with the mail down, saved again: it believed $249, so it is mailed", async () => {
              const { id } = await paying({ plan: "SCALE", monthly: null }, SCALE);
              await adminMoves(id, "GROWTH");
              later(6);
              mails.length = 0;
              await down(() => adminMoves(id, "SCALE"));
              later(7);
              await adminMoves(id, "SCALE");
              later(8);
              await adminMoves(id, "SCALE");
              expect(priceMails()).toEqual([says(SCALE)]);
            });

            it.each<[string, number | null, string, number]>([
              ["changed to Starter", null, "STARTER", STARTER],
              ["taken over at its $420", 420, "GROWTH", 420],
              ["cleared", null, "SCALE", SCALE],
            ])(
              "its own move to Growth, %s with the mail down, saved again: mailed",
              async (_n, special, plan, to) => {
                const { id } = await paying({ plan: "SCALE", monthly: special }, special ?? SCALE);
                await moves(id, "GROWTH", GROWTH);
                later(6);
                await down(() => adminMoves(id, plan));
                later(7);
                await adminMoves(id, plan);
                later(8);
                await adminMoves(id, plan);
                expect(priceMails()).toEqual([says(to)]);
              },
            );

            it("its own move from before its price was kept on the event: told what comes", async () => {
              const { id } = await paying({ plan: "SCALE", monthly: null }, SCALE);
              await moves(id, "GROWTH", GROWTH);
              await ofBefore(id);
              later(6);
              await adminMoves(id, "SCALE");
              expect(priceMails()).toEqual([says(SCALE)]);
            });

            it.each<[string, (id: string) => Promise<unknown>]>([
              [
                "a price mail",
                (tenantId) =>
                  prisma.billingNotificationLog.create({
                    data: {
                      tenantId,
                      milestone: "FEE_CHANGED",
                      key: "2026-10-01T00:00:00.000Z:100:240",
                      sentAt: new Date("2026-10-01T00:00:00.000Z"),
                    },
                  }),
              ],
              [
                "a move of its own that ran long ago",
                (tenantId) =>
                  prisma.billingEvent.create({
                    data: {
                      tenantId,
                      type: "plan.downgrade_scheduled",
                      payload: { toPlan: "GROWTH", effectiveAt: "2026-10-01T12:00:00.000Z" },
                      createdAt: new Date("2026-09-20T00:00:00.000Z"),
                    },
                  }),
              ],
            ])(
              "%s from before this change, and its $240 goes along: no mail",
              async (_n, before) => {
                const { id } = await paying({ monthly: 240 }, 240);
                await before(id);
                later(6);
                expect(await adminMoves(id, "SCALE")).toMatchObject({ notice: "none" });
                expect(priceMails()).toEqual([]);
                later(7);
                await save(id, price(260));
                expect(priceMails()).toEqual([says(260)]);
              },
            );

            it("it cancelled itself, $420 is saved, it stays: one mail, and saved again none", async () => {
              const { id } = await paying({ plan: "SCALE", monthly: 400 }, 400);
              await api.cancel(user(id));
              later(6);
              expect(await save(id, price(420))).toMatchObject({ notice: "none" });
              expect([priceMails(), keptMails()]).toEqual([[], []]);
              later(7);
              await api.resume(user(id));
              later(8);
              await save(id, price(420));
              await adminMoves(id, "SCALE");
              expect([priceMails(), keptMails()]).toEqual([
                [],
                [keeps("Scale", "$420.00 a month")],
              ]);
              expect(await nextCharge(id)).toBe(420);
            });

            describe("it cancelled, a price is saved, and Stripe takes the cancellation back", () => {
              const stays = [keeps("Scale", "$420.00 a month")];
              const cancelled = async (saved: number | null = 420) => {
                const { id, card } = await paying({ plan: "SCALE", monthly: 400 }, 400);
                await api.cancel(user(id));
                later(6);
                if (saved) expect(await save(id, price(saved))).toMatchObject({ notice: "none" });
                later(7);
                return { id, card };
              };
              const atStripe = (card: any, cancel_at_period_end: boolean) =>
                (admin as any).stripe.updateSubscription(card.id, { cancel_at_period_end });
              let message = 0;
              const stripeSays = ({ id, customer }: any) =>
                billing.handleWebhookEvent({
                  id: `evt_${run}_kept_${(message += 1)}`,
                  type: "customer.subscription.updated",
                  data: { object: { id, customer } },
                } as any);
              /** The record its own keep writes; a payment's names its source. */
              const resumed = async (tenantId: string) =>
                (
                  await prisma.billingEvent.findMany({
                    where: { tenantId, type: "subscription.resumed" },
                  })
                ).filter((e) => !(e.payload as any).source).length;

              it("one mail names the price; the message again and a save again send none", async () => {
                const { id, card } = await cancelled();
                await atStripe(card, false);
                await stripeSays(card);
                expect([priceMails(), keptMails()]).toEqual([[], stays]);
                expect([await nextCharge(id), await resumed(id)]).toEqual([420, 1]);
                later(8);
                await stripeSays(card);
                await save(id, price(420));
                await adminMoves(id, "SCALE");
                expect([priceMails(), keptMails()]).toEqual([[], stays]);
              });

              it("two messages at once: one mail", async () => {
                const { card } = await cancelled();
                await atStripe(card, false);
                await Promise.all([stripeSays(card), stripeSays(card)]);
                expect(keptMails()).toEqual(stays);
              });

              it("the message comes in the middle of its own keep: one mail", async () => {
                const { id, card } = await cancelled();
                const { stripe } = admin as any;
                const send = stripe.updateSubscription.getMockImplementation();
                stripe.updateSubscription.mockImplementationOnce(async (...a: any[]) => {
                  const answer = await send(...a);
                  await stripeSays(card);
                  return answer;
                });
                await api.resume(user(id));
                expect(keptMails()).toEqual(stays);
                await stripeSays(card);
                expect([priceMails(), keptMails()]).toEqual([[], stays]);
              });

              it("the message comes late, after it cancelled again: no mail, and it stays cancelled", async () => {
                const { id, card } = await cancelled();
                await atStripe(card, false);
                await atStripe(card, true);
                await stripeSays(card);
                expect([priceMails(), keptMails(), await resumed(id)]).toEqual([[], [], 0]);
                expect((await row(id)).cancelAtPeriodEnd).toBe(true);
              });

              it.each([
                ["no price was saved", null],
                ["the price saved is the one it had", 400],
              ])("%s: as before, no mail", async (_n, saved) => {
                const { id, card } = await cancelled(saved);
                await atStripe(card, false);
                await stripeSays(card);
                expect([priceMails(), keptMails(), await resumed(id)]).toEqual([[], [], 0]);
                expect((await row(id)).cancelAtPeriodEnd).toBe(false);
              });

              it.each([
                ["its own move", true],
                ["a back office move", false],
              ])("%s to Growth is saved meanwhile: only $249 is told", async (_n, own) => {
                const { id, card } = own
                  ? await cancelled()
                  : await paying({ plan: "SCALE", monthly: null }, SCALE);
                if (!own) await api.cancel(user(id));
                await atStripe(card, false);
                (billing as any).syncCoupon.mockImplementationOnce(async () => {
                  if (own) await api.downgrade(user(id), { targetPlanKey: "GROWTH" } as any);
                  else await adminMoves(id, "GROWTH");
                });
                await stripeSays(card);
                expect(keptMails()).toEqual([]);
                expect(mails).toHaveLength(1);
                expect(JSON.stringify(mails)).toContain("$249.00");
                expect(await nextCharge(id)).toBe(GROWTH);
              });

              it("the business is locked here: it is not told that it keeps its plan", async () => {
                const { id, card } = await cancelled();
                await prisma.tenant.update({ where: { id }, data: { status: "READ_ONLY" } });
                await atStripe(card, false);
                await stripeSays(card);
                expect(keptMails()).toEqual([]);
              });

              it("the mail fails, or the message never comes: the next save tells it", async () => {
                const { id, card } = await cancelled();
                await atStripe(card, false);
                await down(() => stripeSays(card));
                later(8);
                await save(id, price(420));
                expect([priceMails(), keptMails()]).toEqual([[says(420)], []]);
                const other = await cancelled();
                await patch(other.id, { cancelAtPeriodEnd: false });
                await save(other.id, price(420));
                expect(priceMails()).toEqual([says(420), says(420)]);
              });
            });

            it("moved up unheard before this change, $150 saved without a mail: $249 was paid this month", async () => {
              const { id } = await paying({ monthly: null }, GROWTH);
              await down(() => adminMoves(id, "STARTER"));
              await ofBefore(id);
              later(6);
              await quiet(id, "GROWTH", 150);
              later(7);
              await adminMoves(id, "GROWTH");
              expect(priceMails()).toEqual([both(GROWTH, 150)]);
            });

            it("its own move is saved though its price cannot be read", async () => {
              const { id } = await paying({ plan: "SCALE", monthly: null }, SCALE);
              const told = jest.spyOn(mutations as any, "toldOnMove").mockImplementation(() => {
                throw new Error("no price");
              });
              await api.downgrade(user(id), { targetPlanKey: "GROWTH" } as any);
              told.mockRestore();
              expect((await row(id)).downgradeToPlanKey).toBe("GROWTH");
            });

            it("moved at once with the mail down, saved again: the price is now $499, once", async () => {
              const { id } = await paying({ monthly: null }, GROWTH);
              await down(() => adminMoves(id, "SCALE"));
              later(6);
              await adminMoves(id, "SCALE");
              later(7);
              await adminMoves(id, "SCALE");
              expect(priceMails()).toEqual([today(SCALE)]);
            });

            it("the business was suspended and let in again while the move waits: still told once", async () => {
              const { id } = await paying({ plan: "SCALE", monthly: null }, SCALE);
              await adminMoves(id, "GROWTH");
              later(6);
              await prisma.billingEvent.create({
                data: {
                  tenantId: id,
                  type: "subscription.resumed",
                  payload: { fromStatus: "SUSPENDED", toStatus: "ACTIVE", platformAdmin: true },
                },
              });
              later(7);
              await adminMoves(id, "GROWTH");
              expect(priceMails()).toHaveLength(1);
              await adminMoves(id, "SCALE");
              expect(priceMails()).toEqual([says(GROWTH), says(SCALE)]);
            });
          });

          describe("the hours between the renewal and the nightly job", () => {
            const march = (due: number) => says(due, "March 1");
            const renewed = async (mailed = true) => {
              const made = await paying({ plan: "SCALE", monthly: null }, SCALE);
              if (mailed) await adminMoves(made.id, "GROWTH");
              else await down(() => adminMoves(made.id, "GROWTH"));
              jest.setSystemTime(new Date("2027-01-31T18:00:00.000Z"));
              await scheduled.applyDue();
              jest.setSystemTime(new Date("2027-02-01T14:00:00.000Z"));
              await nextMonth(made.id, made.card);
              expect(billedCents(made.card)).toBe(GROWTH * 100);
              mails.length = 0;
              return made;
            };

            it.each([
              ["cleared", "SCALE", SCALE],
              ["changed to Starter", "STARTER", STARTER],
            ])("$249 is paid, then %s: told", async (_n, plan, to) => {
              for (const mailed of [true, false]) {
                jest.setSystemTime(new Date(NOW));
                const { id, card } = await renewed(mailed);
                await adminMoves(id, plan);
                expect(priceMails()).toEqual([mailed ? march(to) : both(GROWTH, to, "March 1")]);
                await renewMarch();
                expect(billedCents(card)).toBe(to * 100);
              }
            });

            it("saved again, twice: no mail; cleared after that: $499 is told", async () => {
              const { id } = await renewed();
              await adminMoves(id, "GROWTH");
              jest.setSystemTime(new Date("2027-02-01T15:00:00.000Z"));
              await adminMoves(id, "GROWTH");
              expect(priceMails()).toEqual([]);
              jest.setSystemTime(new Date("2027-02-01T16:00:00.000Z"));
              await adminMoves(id, "SCALE");
              expect(priceMails()).toEqual([march(SCALE)]);
            });

            it.each([true, false])(
              "a price saved then: $249 is what was paid, whatever is put on the card (told before: %s)",
              async (mailed) => {
                const told = (due: number) => (mailed ? march(due) : both(GROWTH, due, "March 1"));
                const { id } = await renewed(mailed);
                await quiet(id, "GROWTH", 150);
                jest.setSystemTime(new Date("2027-02-01T15:00:00.000Z"));
                await save(id, { monthly: 160, annual: null, planKey: "GROWTH" });
                expect(priceMails()).toEqual([told(160)]);
              },
            );

            it("a price saved then for the plan it leaves: $249 stays what was paid", async () => {
              const { id } = await renewed(false);
              await quiet(id, "SCALE", 310);
              jest.setSystemTime(new Date("2027-02-01T15:00:00.000Z"));
              await adminMoves(id, "GROWTH");
              expect(priceMails()).toEqual([both(GROWTH, 310, "March 1")]);
            });

            it("the same with its own price already saved: only the $249 goes off the card", async () => {
              const { id } = await renewed(false);
              const dto = { monthly: SCALE, annual: null, planKey: "SCALE", notify: false };
              await save(id, dto);
              jest.setSystemTime(new Date("2027-02-01T15:00:00.000Z"));
              await adminMoves(id, "SCALE");
              expect(priceMails()).toEqual([both(GROWTH, SCALE, "March 1")]);
            });
          });

          it.each(["CANCELLED", "SUSPENDED", "READ_ONLY", "ACTIVE"])(
            "the card ended at Stripe and the business is %s: no mail, at once or on the day",
            async (status) => {
              const { id, card } = await paying({ monthly: null }, GROWTH);
              card.fake.state.status = "canceled";
              await prisma.tenant.update({
                where: { id },
                data: { status: status as TenantStatus },
              });
              await adminMoves(id, "SCALE");
              later(6);
              await adminMoves(id, "STARTER");
              expect(priceMails()).toEqual([]);
            },
          );

          describe("what only Stripe knows", () => {
            it("two coupons, the first ends before the day: the plan's price before your coupons, no other figure", async () => {
              const { id, card } = await paying({ plan: "SCALE", monthly: null }, SCALE);
              const jan20 = Date.parse("2027-01-20T00:00:00.000Z") / 1000;
              card.discounts = [
                { source: { coupon: "half" }, end: null },
                { source: { coupon: "ten" }, end: null },
                { source: { coupon: "full" }, end: jan20 },
              ];
              await adminMoves(id, "GROWTH");
              expect(priceMails()).toEqual([
                expect.stringContaining(
                  "From February 1, 2027 your monthly price is $249.00. That is the price before your coupons.",
                ),
              ]);
              card.discounts = [card.discounts[2], card.discounts[0]];
              later(6);
              await adminMoves(id, "STARTER");
              expect(priceMails()[1]).toEqual(says(STARTER));
              expect(priceMails()[1]).toContain(BEFORE_COUPON);
              card.discounts = [card.discounts[0]];
              later(7);
              await adminMoves(id, "GROWTH");
              expect(priceMails()[2]).toContain(CHARGED);
            });

            it("the card still pays $199 after the list price rose: cleared, it is told $199", async () => {
              const { id, card } = await paying({ monthly: null }, GROWTH);
              card.fake.state.items[0].price.unit_amount = 19900;
              await adminMoves(id, "GROWTH");
              expect(priceMails()).toEqual([]);
              await adminMoves(id, "STARTER");
              expect(priceMails()).toEqual([says(STARTER)]);
              later(6);
              await adminMoves(id, "GROWTH");
              expect(priceMails()[1]).toEqual(says(199));
              later(7);
              await adminMoves(id, "SCALE");
              expect(priceMails()[2]).toEqual(today(SCALE));
            });

            it("a yearly card stays on Scale's $4,990 after its move to Growth ran: no mail until its price changes", async () => {
              const { id, card } = await paying({ plan: "SCALE", monthly: null }, SCALE);
              await patch(id, { cycle: "ANNUAL", billingInterval: "year" });
              const price = { unit_amount: SCALE * 1000, recurring: { interval: "year" } };
              Object.assign(card.fake.state.items[0].price, price);
              await adminMoves(id, "GROWTH");
              await renew();
              await nextMonth(id, card);
              expect((await row(id)).planKey).toBe("GROWTH");
              await adminMoves(id, "GROWTH");
              expect(priceMails()).toEqual([]);
              await adminMoves(id, "ALL_IN");
              expect(priceMails()).toEqual([today(3990, "yearly")]);
            });

            it("Stripe cannot be read: saved, and the mail leaves out what the card paid", async () => {
              const { id } = await paying({ plan: "SCALE", monthly: null }, SCALE);
              const { stripe } = admin as any;
              stripe.retrieveSubscriptionWithDiscounts.mockRejectedValue(new Error("timed out"));
              await adminMoves(id, "GROWTH");
              expect((await row(id)).downgradeToPlanKey).toBe("GROWTH");
              expect(priceMails()).toEqual([says(GROWTH)]);
              later(6);
              await adminMoves(id, "STARTER");
              expect(priceMails()[1]).toEqual(says(STARTER));
              for (const text of priceMails()) expect(text).not.toContain("charged");
            });

            it("cleared while Stripe cannot be read: no figure is known, so the page says failed; again: $199", async () => {
              const { id, card } = await paying({ monthly: null }, GROWTH);
              card.fake.state.items[0].price.unit_amount = 19900;
              await adminMoves(id, "STARTER");
              later(6);
              noRead();
              expect(await adminMoves(id, "GROWTH")).toMatchObject({ notice: "failed" });
              expect(priceMails()).toEqual([says(STARTER)]);
              later(7);
              expect(await adminMoves(id, "GROWTH")).toMatchObject({ notice: "sent" });
              expect(priceMails()[1]).toEqual(says(199));
              noRead(); // nothing is owed: nothing to say again
              expect(await adminMoves(id, "GROWTH")).toMatchObject({ notice: "none" });
            });

            it("Stripe cannot be read and the card ended there: the push finds out, no mail", async () => {
              const { id, card } = await paying({ monthly: null }, GROWTH);
              await down(() => adminMoves(id, "STARTER")); // a mail is still owed
              card.fake.state.status = "canceled";
              noRead();
              expect(await adminMoves(id, "SCALE")).toMatchObject({ notice: "none" });
              later(6);
              expect(await adminMoves(id, "SCALE")).toMatchObject({ notice: "none" });
              expect(priceMails()).toEqual([]);
            });

            it("an add-on no row owns stands first at Stripe: the plan's price is told, not $15", async () => {
              const { id, card } = await paying({ monthly: null }, GROWTH);
              const product = { id: "rf_addon_extra", metadata: { addonSku: "EXTRA" } };
              card.fake.state.items.unshift({
                id: "si_extra",
                quantity: 1,
                price: { unit_amount: 1500, product, recurring: { interval: "month" } },
              });
              await adminMoves(id, "STARTER");
              later(6);
              await adminMoves(id, "GROWTH");
              expect(priceMails()).toEqual([says(STARTER), says(GROWTH)]);
            });

            it("only a $15 add-on is prorated, the special price goes along: no mail, now or saved again", async () => {
              const sku = { planVersionId: createdCatalogId as string, sku: "BUYER_PORTAL" };
              const data = { ...sku, name: "Portal", monthlyPrice: 15, includedAtPlan: "SCALE" };
              await prisma.addonSku.create({ data: { ...data, grantsFlags: [] } as any });
              try {
                const { id, card } = await paying({ monthly: 240 }, 240);
                await prisma.tenantAddon.create({
                  data: {
                    tenantId: id,
                    addonKey: "buyer_portal",
                    sku: "BUYER_PORTAL",
                    priceSnapshot: 15,
                    stripeItemId: "si_extra",
                  },
                });
                const product = "rf_addon_buyer_portal";
                card.fake.state.items.push({
                  id: "si_extra",
                  quantity: 1,
                  price: { unit_amount: 1500, product, recurring: { interval: "month" } },
                });
                await adminMoves(id, "SCALE");
                const sent = card.fake.updateSubscription.mock.calls.at(-1)?.[1];
                expect(sent).toMatchObject({
                  items: [{ id: "si_extra", deleted: true }],
                  proration_behavior: "create_prorations",
                });
                later(6);
                await adminMoves(id, "SCALE");
                expect(priceMails()).toEqual([]);
              } finally {
                await prisma.addonSku.deleteMany({ where: sku });
              }
            });

            it("Stripe takes 4 s and the business changes its plan at that moment: neither is refused, the mail is true", async () => {
              const { id } = await paying({ plan: "SCALE", monthly: null }, SCALE);
              slowRead();
              let over = false;
              const saved = adminMoves(id, "STARTER").finally(() => (over = true));
              await api.downgrade(user(id), { targetPlanKey: "GROWTH" } as any);
              expect(over).toBe(false);
              tick();
              expect(await saved).toMatchObject({ notice: "sent" });
              expect((await row(id)).downgradeToPlanKey).toBe("STARTER");
              // what was read is of the row before its own change, so it is not used
              expect(priceMails()).toEqual([says(STARTER)]);
              expect(priceMails()[0]).not.toContain("charged");
            }, 30_000);

            it("five businesses at once with a 4 s read: all are saved, and a sixth one's own move with them", async () => {
              const ids: string[] = [];
              for (let n = 0; n < 6; n += 1) {
                jest.setSystemTime(new Date(NOW));
                ids.push((await paying({ plan: "SCALE", monthly: null }, SCALE)).id);
              }
              slowRead();
              const own = ids.pop() as string;
              const saves = ids.map((id) => adminMoves(id, "GROWTH"));
              await api.downgrade(user(own), { targetPlanKey: "GROWTH" } as any);
              for (const done of await Promise.all(saves))
                expect(done).toMatchObject({ downgradeToPlanKey: "GROWTH", notice: "sent" });
            }, 60_000);

            it("a bulk move stops reading after a read that failed: saved, and told what is true either way", async () => {
              const { id } = await paying({ plan: "SCALE", monthly: null }, SCALE);
              const { stripe } = admin as any;
              expect(await adminMoves(id, "SCALE")).toMatchObject({ cardUnread: false });
              noRead();
              expect(await adminMoves(id, "SCALE")).toMatchObject({ cardUnread: true });
              stripe.retrieveSubscriptionWithDiscounts.mockClear();
              tick();
              const dto: any = { plan: "GROWTH", reason: "asked by phone", skipCardRead: true };
              expect(await admin.updatePlan(id, dto, null)).toMatchObject({ notice: "sent" });
              expect(stripe.retrieveSubscriptionWithDiscounts).not.toHaveBeenCalled();
              expect(priceMails()).toEqual([says(GROWTH)]);
              expect(priceMails()[0]).not.toContain("charged");
            });
          });

          describe("the last thing told, whoever said it", () => {
            it.each([
              ["cleared", "SCALE"],
              ["taken over", "GROWTH"],
            ])(
              "its own move told $249, $420 saved from today, then %s: $420 now and $249, then $420",
              async (_n, plan) => {
                const { id, card } = await paying({ plan: "SCALE", monthly: 400 }, 400);
                await moves(id, "GROWTH", GROWTH);
                later(6);
                const dto = { monthly: 420, annual: null, planKey: "SCALE" };
                await save(id, { ...dto, effective: "now_prorated" });
                expect(priceMails()).toEqual([
                  expect.stringMatching(
                    /\nYour monthly price is \$420\.00 now\. From February 1, 2027 it's \$249\.00\.\s+Your next invoice includes a part-month/,
                  ),
                ]);
                later(7);
                await adminMoves(id, plan);
                expect(priceMails()[1]).toEqual(says(420));
                await renew();
                expect(await pays(id, card)).toEqual(all(plan, 420));
              },
            );

            it("its own move and a back office change of before the record, then cleared: told once", async () => {
              const { id } = await paying({ plan: "SCALE", monthly: null }, SCALE);
              await moves(id, "GROWTH", GROWTH);
              later(6);
              await down(() => adminMoves(id, "STARTER"));
              await ofBefore(id);
              later(7);
              await adminMoves(id, "SCALE");
              later(8);
              await adminMoves(id, "SCALE");
              expect(priceMails()).toEqual([both(SCALE)]);
            });

            it("moved at once with the mail down, then moved down: both prices, with the part month", async () => {
              const { id } = await paying({ monthly: null }, GROWTH);
              await down(() => adminMoves(id, "SCALE"));
              later(6);
              await adminMoves(id, "STARTER");
              expect(priceMails()).toEqual([
                expect.stringMatching(
                  /\nYour monthly price is \$499\.00 now\. From February 1, 2027 it's \$99\.00\.\s+Your next invoice includes a part-month/,
                ),
              ]);
            });

            it("a price saved with the mail down, or without a mail: saved again, it is told once", async () => {
              const { id } = await paying({ plan: "SCALE", monthly: 400 }, 400);
              const dto = { monthly: 420, annual: null, planKey: "SCALE" };
              await down(() => save(id, dto));
              later(6);
              await save(id, dto);
              later(7);
              await save(id, dto);
              expect(priceMails()).toEqual([says(420)]);
              later(8);
              await quiet(id, "SCALE", 430);
              later(9);
              await adminMoves(id, "SCALE");
              expect(priceMails()).toEqual([says(420), says(430)]);
            });

            it("a price save is a price change on its own record: not a plan change, nothing booked, no figures out", async () => {
              const { id } = await paying({ plan: "SCALE", monthly: 400 }, 400);
              const rows = () =>
                prisma.billingEvent.findMany({
                  where: { tenantId: id },
                  orderBy: { createdAt: "asc" },
                });
              const had = (await rows()).length;
              await down(() => save(id, { monthly: 420, annual: null, planKey: "SCALE" }));
              const added = (await rows()).slice(had);
              // one save writes both rows, which can share a createdAt: no order is asked of them
              expect(
                added.map((e) => [e.type, e.amountDelta && Number(e.amountDelta)]).sort(),
              ).toEqual([
                ["plan.changed", 20], // the MRR booking of every price save, as on master
                ["price.changed", null],
              ]);
              expect(added.find((e) => e.type === "price.changed")!.payload).toMatchObject({
                before: { now: 400, due: 400 },
              });
              const exporter = new SubscriptionService(
                prisma as any,
                {} as any,
                {} as any,
                {} as any,
              );
              jest.spyOn(exporter, "getSubscription").mockResolvedValue({} as any);
              jest.spyOn(exporter, "getUsage").mockResolvedValue([] as any);
              const out = (await exporter.getExport(id)).billingEvents;
              expect(out.filter((e) => e.type === "price.changed")).toEqual([
                {
                  type: "price.changed",
                  createdAt: expect.any(Date),
                  actor: "system",
                  payload: {},
                },
              ]);
              const history = await new StaffRefundService(
                prisma as any,
                {} as any,
              ).listBillingEvents(id);
              expect(history.filter((e) => e.type === "price.changed").map((e) => e.label)).toEqual(
                ["Price changed"],
              );
              later(6);
              await adminMoves(id, "SCALE");
              expect(priceMails()).toEqual([says(420)]);
            });

            it("a price for a plan it neither is on nor moves to: no record, no mail; for the plan it moves to: told", async () => {
              const { id } = await paying({ plan: "SCALE", monthly: null }, SCALE);
              await adminMoves(id, "GROWTH");
              const kept = () =>
                prisma.billingEvent.count({ where: { tenantId: id, type: "price.changed" } });
              later(6);
              expect((await save(id, { ...price(150), planKey: "STARTER" })).notice).toBe("none");
              expect(await kept()).toBe(0);
              later(7);
              await save(id, { ...price(150), shownOn: "GROWTH" }); // the form was opened on Growth
              expect(await kept()).toBe(1);
              expect(priceMails()).toEqual([says(GROWTH), says(150)]);
            });

            it("a payment by hand while its own move waits: the card is charged no more, so no mail", async () => {
              const { id } = await paying({ plan: "SCALE", monthly: null }, SCALE);
              await moves(id, "GROWTH", GROWTH);
              later(6);
              const check = { paymentMethod: "CHECK", billingPeriodDays: 30 };
              await admin.activateManualSubscription(id, check as any, null as any);
              expect((await row(id)).downgradeToPlanKey).toBe("GROWTH");
              for (const [n, plan] of ["STARTER", "SCALE"].entries()) {
                later(7 + n);
                expect(await adminMoves(id, plan)).toMatchObject({ notice: "none" });
              }
              await save(id, price(150));
              expect(priceMails()).toEqual([]);
            });

            it.each<[string, number | null, string | null, number[]]>([
              ["its own $400", 400, "ENTERPRISE", [500]],
              ["$100 kept for Growth", 100, "GROWTH", [100, 500]],
              ["none", null, null, [249]],
            ])(
              "on Enterprise at $400, special price %s: saved again, moved to Growth, a price saved",
              async (_n, monthly, planKey, told) => {
                const { id, card } = await paying({ plan: "SCALE", monthly: 400 }, 400);
                await patch(id, {
                  planKey: "ENTERPRISE",
                  priceOverrideMonthly: monthly,
                  priceOverridePlanKey: planKey,
                });
                await prisma.tenant.update({ where: { id }, data: { plan: "ENTERPRISE" } });
                await adminMoves(id, "ENTERPRISE");
                expect(priceMails()).toEqual([]);
                later(6);
                await adminMoves(id, "GROWTH");
                later(7);
                // on Growth without a special price, this one is kept for Enterprise: nothing to tell
                await save(id, { ...price(500), shownOn: "ENTERPRISE" });
                expect(priceMails()).toEqual(told.map((due) => says(due)));
                expect([await nextCharge(id), billedCents(card)]).toEqual([
                  told.at(-1),
                  told.at(-1)! * 100,
                ]);
              },
            );

            it("a move saved unread, then a price without a mail: no price is named for today", async () => {
              const { id } = await paying({ monthly: null }, GROWTH);
              noRead();
              await down(() => adminMoves(id, "STARTER"));
              later(6);
              await quiet(id, "GROWTH", 150);
              later(7);
              await adminMoves(id, "GROWTH");
              expect(priceMails()).toEqual([says(150)]);
            });

            it("the first save after its move ran could not read Stripe: no price is named for today", async () => {
              const { id, card } = await paying({ plan: "SCALE", monthly: 150 }, 150);
              later(6);
              await api.downgrade(user(id), { targetPlanKey: "ALL_IN" } as any);
              jest.setSystemTime(new Date("2027-01-31T18:00:00.000Z"));
              await scheduled.applyDue();
              jest.setSystemTime(new Date("2027-02-01T14:00:00.000Z"));
              await nextMonth(id, card);
              noRead();
              await down(() => adminMoves(id, "GROWTH"));
              jest.setSystemTime(new Date("2027-02-01T15:00:00.000Z"));
              await adminMoves(id, "SCALE");
              expect(priceMails()).toEqual([says(150, "March 1")]);
            });

            /** The first mail starts 2 s after its save; `second` is saved meanwhile. */
            const whileOnItsWay = async (id: string, second: string) => {
              const real = BillingNotificationService.prototype.notifyFeeChanged;
              const late = jest
                .spyOn(BillingNotificationService.prototype, "notifyFeeChanged")
                .mockImplementationOnce(async function (this: any, ...a) {
                  await new Promise((r) => setTimeout(r, 2000));
                  return real.apply(this, a);
                });
              const first = adminMoves(id, "GROWTH");
              await new Promise((r) => setTimeout(r, 500)); // saved, its mail still on the way
              await Promise.all([first, adminMoves(id, second)]).finally(() => late.mockRestore());
            };

            it("the same move saved twice before the first mail is out: one mail", async () => {
              const { id } = await paying({ plan: "SCALE", monthly: null }, SCALE);
              await whileOnItsWay(id, "GROWTH");
              expect(priceMails()).toEqual([says(GROWTH)]);
            });

            it("undone before the first mail is out: the undo is told too", async () => {
              const { id } = await paying({ plan: "SCALE", monthly: null }, SCALE);
              await whileOnItsWay(id, "SCALE");
              expect(priceMails()).toHaveLength(2);
              expect(priceMails()).toContainEqual(says(SCALE));
            });

            it("a mail that cannot be made after its save is recorded: failed, and the next save tells it", async () => {
              const { id } = await paying({ plan: "SCALE", monthly: null }, SCALE);
              const coupon = jest
                .spyOn(BillingNotificationService.prototype as any, "hasCouponOn")
                .mockRejectedValueOnce(new Error("db"));
              expect(await adminMoves(id, "GROWTH")).toMatchObject({ notice: "failed" });
              coupon.mockRestore();
              later(6);
              expect(await adminMoves(id, "GROWTH")).toMatchObject({ notice: "sent" });
              expect(priceMails()).toEqual([says(GROWTH)]);
            });

            it("a test business: its mail is always held, and the page is not told to save again", async () => {
              const { id } = await paying({ plan: "SCALE", monthly: null }, SCALE);
              mailHeld = true;
              expect(await adminMoves(id, "GROWTH")).toMatchObject({ notice: "test_business" });
            });
          });

          it("the save says what happened with the mail", async () => {
            const { id } = await paying({ plan: "SCALE", monthly: null }, SCALE);
            await expect(adminMoves(id, "SCALE")).resolves.toMatchObject({ notice: "none" });
            mailDown = true;
            await expect(adminMoves(id, "GROWTH")).resolves.toMatchObject({ notice: "failed" });
            mailDown = false;
            later(6);
            await expect(adminMoves(id, "GROWTH")).resolves.toMatchObject({ notice: "sent" });
            await prisma.user.updateMany({
              where: { tenantId: id },
              data: { status: "SUSPENDED" },
            });
            later(7);
            await expect(adminMoves(id, "STARTER")).resolves.toMatchObject({
              notice: "no_recipients",
              downgradeToPlanKey: "STARTER",
            });
          });

          // Mail failures, saves without a mail, failed reads, list price edits and the hours before the nightly job: after
          // each save whose mail goes out, the business was last told what its card pays now and from the renewal on.
          it.each([
            ["before the renewal", 3090, false, false],
            ["renewed, the nightly job not yet run", 1309, true, false],
            ["Stripe often cannot be read", 2712, false, true],
          ])(
            "40 random series, %s: the last thing told is what the card pays, or the page said failed",
            async (_n, start, gap, blind) => {
              let seed = start;
              const pickOf = <T>(from: T[]): T => {
                seed = (seed * 1103515245 + 12345) % 2147483648;
                return from[Math.floor((seed / 2147483648) * from.length)];
              };
              const plans = ["STARTER", "GROWTH", "ALL_IN", "SCALE"];
              const prices = [STARTER, GROWTH, ALL_IN, SCALE];
              const seen = new Set<string>();
              for (let round = 0; round < 40; round += 1) {
                jest.setSystemTime(new Date(NOW));
                const special = pickOf([null, 240]);
                const { id, card } = await paying({ monthly: special }, special ?? GROWTH);
                const { calls } = card.fake.updateSubscription.mock;
                const told = { now: special ?? GROWTH, due: special ?? GROWTH };
                let paidNow = told.now;
                let [mailed, pushed] = [mails.length, calls.length];
                const done: string[] = [];
                /** The new mails say something, and Stripe was sent something. */
                const read = () => {
                  const figure = (m: { text: string }, say: RegExp) =>
                    Number(m.text.match(say)?.[1].replace(",", "")) || null;
                  for (const m of mails.slice(mailed)) {
                    const now = figure(m, /price is \$([\d,.]+) now/);
                    const due = figure(
                      m,
                      /(?:2027 your monthly price is|it's|it is) \$([\d,.]+\d)/,
                    );
                    if (now) Object.assign(told, { now, due: now });
                    if (due) told.due = due;
                  }
                  for (const [, sent] of calls.slice(pushed)) {
                    const base = sent.items.find((i: any) => i.id === "si_base" && i.price_data);
                    if (base && sent.proration_behavior === "create_prorations")
                      paidNow = base.price_data.unit_amount / 100;
                  }
                  [mailed, pushed] = [mails.length, calls.length];
                };
                const check = async (saved: any) => {
                  read();
                  if (saved.notice === "failed") return seen.add("failed");
                  const pays = { now: paidNow, due: await nextCharge(id) };
                  expect({ round, done, special, ...told }).toEqual({
                    round,
                    done,
                    special,
                    ...pays,
                  });
                };
                const act = async (what: string) => {
                  const sub = await row(id);
                  const plan = pickOf(plans);
                  const [at, on] = [plans.indexOf(plan), plans.indexOf(sub.planKey)];
                  const waits = sub.downgradeToPlanKey;
                  const unheard = pickOf([true, false]);
                  done.push(`${what} ${plan}${unheard ? " unheard" : ""}`);
                  seen.add(what);
                  if (what === "admin") {
                    if (blind && pickOf([true, false])) noRead();
                    if (unheard) await down(() => adminMoves(id, plan));
                    else await check(await adminMoves(id, plan));
                  } else if (what === "price") {
                    const planKey = waits ? pickOf([sub.planKey, waits]) : sub.planKey;
                    const effective = pickOf(["next_cycle", "now_prorated"]);
                    const dto = { monthly: pickOf([150, 310]), annual: null, planKey, effective };
                    tick();
                    if (!unheard) await check(await save(id, dto));
                    else if (pickOf([true, false])) await save(id, { ...dto, notify: false });
                    else await down(() => save(id, dto));
                  } else if (what === "list" && plan !== sub.planKey) {
                    await list(plan, pickOf([prices[at], prices[at] + 30]));
                  } else if (what === "keep" && waits) await api.resume(user(id));
                  else if (what === "own" && at < on) {
                    await api.downgrade(user(id), { targetPlanKey: plan } as any);
                    told.due = (await pricing.scheduledPrice(id, sub.periodEnd))!.monthly; // its mail said so
                  } else if (what === "own" && at > on) {
                    await api.upgrade(user(id), { planKey: plan } as any);
                    told.now = told.due = (await pricing.resolveTenantPricing(id)).monthly; // its page said so
                  }
                  read();
                  // its own page also says what it pays today
                  if (what === "own" || what === "keep") told.now = paidNow;
                };
                try {
                  const actions = 1 + pickOf([0, 1, 2, 3]);
                  for (let n = 0; n < actions; n += 1) {
                    later(6 + n);
                    await act(pickOf(["admin", "admin", "price", "own", "keep", "list"]));
                  }
                  if (gap) {
                    jest.setSystemTime(new Date("2027-01-31T18:00:00.000Z"));
                    await scheduled.applyDue();
                    jest.setSystemTime(new Date("2027-02-01T14:00:00.000Z"));
                    await nextMonth(id, card);
                    paidNow = billedCents(card) / 100;
                    told.now = told.due; // the day came
                    await act(pickOf(["admin", "price", "list"]));
                    jest.setSystemTime(new Date("2027-02-01T15:00:00.000Z"));
                  } else later(10);
                  const last = pickOf(plans);
                  done.push(`last ${last}`);
                  if (blind) await adminMoves(id, last).finally(() => done.push("again"));
                  await check(await adminMoves(id, last));
                  if (gap) {
                    jest.setSystemTime(new Date("2027-02-02T02:00:00.000Z"));
                    await cron.applyScheduledDowngrades();
                    await renewMarch();
                  } else await renew();
                  expect({ round, done, special, card: billedCents(card) / 100 }).toEqual({
                    round,
                    done,
                    special,
                    card: told.due,
                  });
                } finally {
                  for (const [n, plan] of plans.entries()) await list(plan, prices[n]);
                }
              }
              const all = ["admin", ...(blind ? ["failed"] : []), "keep", "list", "own", "price"];
              expect([...seen].sort()).toEqual(all);
            },
            400_000,
          );
        });
      });

      describe("a price saved after the renewal, before the job of that night moves the plan", () => {
        const RENEWED = "2027-02-01T20:00:00.000Z";
        const JOB = "2027-02-02T02:00:00.000Z";
        const sent = (card: any) => card.fake.updateSubscription.mock.calls.length;
        /** Scale at $499 with a move to All-in; February 1 has charged `charged`. */
        const renewed = async (
          own: boolean,
          special: number | null,
          plan: string,
          charged: number,
        ) => {
          const { id, card } = await paying(
            { plan: "SCALE", monthly: plan === "SCALE" ? special : null },
            (plan === "SCALE" && special) || SCALE,
          );
          if (plan !== "SCALE") await save(id, { monthly: special, annual: null, planKey: plan });
          if (own) await api.downgrade(user(id), { targetPlanKey: "ALL_IN" } as any);
          else await adminMoves(id, "ALL_IN");
          jest.setSystemTime(new Date("2027-01-31T18:00:00.000Z"));
          await scheduled.applyDue();
          expect(billedCents(card)).toBe(charged * 100);
          jest.setSystemTime(new Date(RENEWED));
          await nextMonth(id, card);
          mails = [];
          return { id, card };
        };
        /** What the last price mail names for March 1; null: no mail. */
        const told = () => {
          const last = mails.filter((m) => m.subject.includes("price is changing")).at(-1);
          return last
            ? Number(
                last.text
                  .match(/\$[\d.]+\d/g)
                  ?.at(-1)
                  ?.slice(1),
              )
            : null;
        };

        const forAllIn = { monthly: 310, annual: null, planKey: "ALL_IN" };
        const cleared = { monthly: null, annual: null };
        it.each<[string, boolean, number | null, string, number, any, number, number | null]>([
          ["its own move, $310 saved for All-in", true, null, "SCALE", ALL_IN, forAllIn, 310, 310],
          [
            "the platform admin's, $310 saved for All-in",
            false,
            null,
            "SCALE",
            ALL_IN,
            forAllIn,
            310,
            310,
          ],
          [
            "its own, All-in's $310 cleared",
            true,
            310,
            "ALL_IN",
            310,
            { ...cleared, planKey: "ALL_IN" },
            ALL_IN,
            ALL_IN,
          ],
          [
            "the platform admin's, All-in's $310 cleared",
            false,
            310,
            "ALL_IN",
            310,
            { ...cleared, planKey: "ALL_IN" },
            ALL_IN,
            ALL_IN,
          ],
          [
            "the platform admin's, the $420 that went along cleared",
            false,
            420,
            "SCALE",
            420,
            cleared,
            ALL_IN,
            ALL_IN,
          ],
          [
            "its own, the $420 that stayed on Scale cleared",
            true,
            420,
            "SCALE",
            ALL_IN,
            cleared,
            ALL_IN,
            null,
          ],
          [
            "its own, $310 saved for Scale",
            true,
            null,
            "SCALE",
            ALL_IN,
            { ...forAllIn, planKey: "SCALE" },
            ALL_IN,
            null,
          ],
        ])(
          "%s: March 1 charges what was last told",
          async (_n, own, special, plan, charged, dto, march, mail) => {
            for (const effective of ["next_cycle", "now_prorated"]) {
              const { id, card } = await renewed(own, special, plan, charged);
              await save(id, { ...dto, effective });
              expect(billedCents(card)).toBe(march * 100);
              // "Now, prorated" on today's plan is told as today's change, and March 1 with it
              expect(told()).toBe(effective === "next_cycle" ? mail : march);
              const before = sent(card);
              jest.setSystemTime(new Date(JOB));
              await cron.applyScheduledDowngrades();
              await scheduled.applyDue();
              expect(await pays(id, card)).toEqual(all("ALL_IN", march));
              await renewMarch();
              expect([billedCents(card), sent(card)]).toEqual([march * 100, before]);
              jest.setSystemTime(new Date(NOW));
            }
          },
        );

        it.each([true, false])(
          "Stripe has not renewed yet (its own move: %s): the save leaves the card alone, and the hourly job too",
          async (own) => {
            const { id, card } = await paying({ plan: "SCALE", monthly: null }, SCALE);
            if (own) await api.downgrade(user(id), { targetPlanKey: "ALL_IN" } as any);
            else await adminMoves(id, "ALL_IN");
            const before = sent(card);
            jest.setSystemTime(new Date("2027-02-01T12:00:30.000Z"));
            await save(id, forAllIn);
            expect([billedCents(card), sent(card)]).toEqual([SCALE * 100, before]);
            // renewed: the hourly job still takes no move whose day has passed, the next save does
            jest.setSystemTime(new Date(RENEWED));
            await nextMonth(id, card);
            await scheduled.applyDue();
            expect(sent(card)).toBe(before);
            await save(id, { ...forAllIn, monthly: 320 });
            expect(billedCents(card)).toBe(32000);
          },
        );
      });

      describe("the price form is left open while the business moves", () => {
        const set = { monthly: 150, annual: null };
        const clear = { monthly: null, annual: null };
        const up = (id: string) => api.upgrade(user(id), { planKey: "SCALE" } as any);
        const changed = () =>
          mails
            .filter((m) => m.subject.includes("price is changing"))
            .map((m) => m.text.match(/2027 your monthly price is (\$[\d,.]+\d)\./)?.[1]);
        /** Saves, and reads the answer, the row, the page, the booked price, the card and the mail. */
        const saves = async (id: string, card: any, dto: Record<string, unknown>) => {
          mails.length = 0;
          const answer: any = await save(id, dto);
          const now = await pays(id, card);
          expect([answer.planKey, answer.monthly]).toEqual([now.plan, now.page]);
          const { priceOverrideMonthly: price } = await row(id);
          return {
            ...now,
            stored: price && Number(price),
            keptFor: answer.setAside?.planKey ?? null,
            mail: changed(),
          };
        };
        const onScale = (price: number) => ({
          ...all("SCALE", price),
          stored: price,
          keptFor: null,
          mail: [`$${price}.00`],
        });

        it("the platform admin moved it and $100 went along: $150 is stored, booked, charged and mailed", async () => {
          const { id, card } = await paying();
          await adminMoves(id, "SCALE");
          expect(await saves(id, card, { ...set, shownOn: "GROWTH" })).toEqual(onScale(150));
        });

        it("the same, Clear: Scale's list price", async () => {
          const { id, card } = await paying();
          await adminMoves(id, "SCALE");
          expect(await saves(id, card, { ...clear, shownOn: "GROWTH" })).toEqual({
            ...onScale(SCALE),
            stored: null,
          });
        });

        it("an old page names no plan: the plan the business is on, as before", async () => {
          const { id, card } = await paying();
          await adminMoves(id, "SCALE");
          expect(await saves(id, card, set)).toEqual(onScale(150));
        });

        it("no move: $150 on Growth", async () => {
          const { id, card } = await paying();
          expect(await saves(id, card, { ...set, shownOn: "GROWTH" })).toEqual({
            ...onScale(150),
            plan: "GROWTH",
          });
        });

        it("the business moved itself: $150 is for Growth, and Scale stays $499 with no mail", async () => {
          const { id, card } = await paying();
          await up(id);
          expect(await saves(id, card, { ...set, shownOn: "GROWTH" })).toEqual({
            ...all("SCALE", SCALE),
            stored: 150,
            keptFor: "GROWTH",
            mail: [],
          });
          expect(await saves(id, card, { ...clear, shownOn: "GROWTH" })).toEqual({
            ...all("SCALE", SCALE),
            stored: null,
            keptFor: null,
            mail: [],
          });
        });

        it.each([
          [
            "its own",
            true,
            { planKey: "STARTER", planName: "Starter", day: "February 1", monthly: 99 },
          ],
          ["the platform admin's", false, null],
        ])(
          "a move to Starter scheduled meanwhile, %s: the answer says so",
          async (_n, own, says) => {
            const { id, card } = await paying();
            if (own) await moves(id, "STARTER", STARTER);
            else await adminMoves(id, "STARTER");
            for (const effective of ["next_cycle", "now_prorated"]) {
              const answer: any = await save(id, { ...set, shownOn: "GROWTH", effective });
              expect(answer).toMatchObject({ planKey: "GROWTH", monthly: 150, moves: says });
            }
            await renew();
            expect(await pays(id, card)).toEqual(all("STARTER", says?.monthly ?? 150));
          },
        );

        it("the platform admin moved it while $100 is kept for Starter: $150 is for Growth, the answer says so", async () => {
          const { id, card } = await paying({ plan: "STARTER" });
          await api.upgrade(user(id), { planKey: "GROWTH" } as any);
          await adminMoves(id, "SCALE");
          expect(await saves(id, card, { ...set, shownOn: "GROWTH" })).toEqual({
            ...all("SCALE", SCALE),
            stored: 150,
            keptFor: "GROWTH",
            mail: [],
          });
        });
      });

      describe("paid by hand while a move waits", () => {
        /** Pays $100 by check until February 1. */
        const byHand = (plan = "GROWTH") =>
          business({
            plan,
            status: TenantStatus.ACTIVE,
            sub: {
              basePriceSnapshot: SPECIAL,
              externalPayment: true,
              periodStart: new Date("2027-01-01T06:00:00.000Z"),
              periodEnd: new Date("2027-02-01T06:00:00.000Z"),
            },
          });
        /** The back office records a check and picks no package. */
        const check = (id: string) =>
          admin.activateManualSubscription(
            id,
            { paymentMethod: "CHECK", billingPeriodDays: 30 } as any,
            null as any,
          );
        const toStarter = (id: string, own: boolean) =>
          own ? moves(id, "STARTER", STARTER) : adminMoves(id, "STARTER");
        const waits = async (id: string) => ((await admin.getTenantPricing(id)) as any).scheduled;
        const reads = async (id: string) => [
          (await row(id)).planKey,
          (await page(id)).monthlyPrice,
          await booked(id),
        ];

        it.each([
          ["its own move", true, STARTER],
          ["the platform admin's move", false, SPECIAL],
        ])("%s to Starter outlives the payment, and so does its price", async (_n, own, price) => {
          const id = await byHand();
          await toStarter(id, own);
          await check(id);
          expect(await waits(id)).toMatchObject({ planKey: "STARTER", monthly: price });
          const day = (await row(id)).downgradeEffectiveAt;
          expect((await pricing.priceAt(id, day)).monthly).toBe(price);
          expect(await reads(id)).toEqual(["GROWTH", SPECIAL, SPECIAL]);
          await renew();
          expect(await reads(id)).toEqual(["STARTER", price, price]);
        });

        it("on Core, which has no list price: its own move still leaves the $100 behind", async () => {
          const id = await byHand("CORE");
          await toStarter(id, true);
          await check(id);
          expect(await waits(id)).toMatchObject({ planKey: "STARTER", monthly: STARTER });
          expect((await page(id)).monthlyPrice).toBe(SPECIAL);
          await renew();
          expect(await reads(id)).toEqual(["STARTER", STARTER, STARTER]);
        });

        it.each([
          ["its own move", true, STARTER],
          ["the platform admin's move", false, SPECIAL],
        ])("%s: $50 saved for Starter, Growth loses its list price: $50", async (_n, own) => {
          const id = await byHand();
          await toStarter(id, own);
          await save(id, { monthly: 50, annual: null, planKey: "STARTER" });
          const where = { planVersionId: createdCatalogId, planKey: "GROWTH" };
          await prisma.planDefinition.updateMany({ where, data: { monthlyPrice: null } });
          try {
            expect(await waits(id)).toMatchObject({ planKey: "STARTER", monthly: 50 });
            await check(id);
            expect(await waits(id)).toMatchObject({ planKey: "STARTER", monthly: 50 });
            await renew();
            expect(await reads(id)).toEqual(["STARTER", 50, 50]);
          } finally {
            await prisma.planDefinition.updateMany({ where, data: { monthlyPrice: GROWTH } });
          }
        });

        it.each([
          ["its own move", true, STARTER, "catalog"],
          ["the platform admin's move", false, SPECIAL, "override"],
        ])("Get Paid, %s: both plans, and the next one's price", async (_n, own, price, source) => {
          const id = await byHand();
          await toStarter(id, own);
          const planName = "Growth until February 1, 2027. After that, Starter";
          expect(await requests.view(id)).toMatchObject({
            planName,
            price: { monthly: price, source },
          });
          await requests.ask(id, "staff");
          expect(mails.at(-1)?.text).toContain(`You're on ${planName} at $${price}.00 a month.`);
        });
      });
    });
  });

  describe("a trial that ended, paying by card first", () => {
    const ended = async (o: Start = {}) => {
      cardFirst = true;
      return business({ status: "READ_ONLY", ...o });
    };

    it("picks Scale: not refused, quoted and billed $499; a page left unpaid changes nothing", async () => {
      const id = await ended();
      expect((await quote(id, "SCALE")).change).toMatchObject({
        action: "CHECKOUT",
        monthly: SCALE,
        checkoutTotal: SCALE,
        ownPrice: null,
      });
      await api.createCheckout(user(id), { planKey: "SCALE" } as any);
      const p = [...pages.values()].at(-1);
      expect(p.line_items[0].price_data.unit_amount).toBe(SCALE * 100);
      expect(await row(id)).toMatchObject({ planKey: "GROWTH", priceOverridePlanKey: null });
      const card = await pay(p);
      expect(await row(id)).toMatchObject({ planKey: "SCALE", priceOverridePlanKey: "GROWTH" });
      expect([await booked(id), billedCents(card)]).toEqual([SCALE, SCALE * 100]);
    });

    it("on Scale, its price kept for Growth, picks Growth: quoted, billed and booked $100", async () => {
      const id = await ended({
        plan: "SCALE",
        sub: { priceOverridePlanKey: "GROWTH", basePriceSnapshot: SCALE },
      });
      expect((await quote(id, "GROWTH")).change).toMatchObject({
        action: "CHECKOUT",
        monthly: SPECIAL,
        checkoutTotal: SPECIAL,
        ownPrice: SPECIAL,
      });
      await api.createCheckout(user(id), { planKey: "GROWTH" } as any);
      const card = await pay([...pages.values()].at(-1));
      expect(await row(id)).toMatchObject({ planKey: "GROWTH", priceOverridePlanKey: "GROWTH" });
      expect([await booked(id), billedCents(card)]).toEqual([SPECIAL, SPECIAL * 100]);
    });

    it("pays for its own plan: $100, and no plan is named", async () => {
      const id = await ended();
      await api.createCheckout(user(id), { planKey: "GROWTH" } as any);
      const card = await pay([...pages.values()].at(-1));
      expect([await mark(id), billedCents(card)]).toEqual([null, SPECIAL * 100]);
    });
  });

  describe("the platform admin", () => {
    it("sees the price kept for Growth apart from Scale's own, and an empty save leaves it there", async () => {
      const id = await business();
      await pick(id, "SCALE");
      expect(await admin.getTenantPricing(id)).toMatchObject({
        planKey: "SCALE",
        monthly: SCALE,
        source: "catalog",
        override: { monthly: null, annual: null },
        setAside: { planKey: "GROWTH", monthly: SPECIAL, annual: null },
      });
      await save(id, { monthly: null, annual: null, planKey: "SCALE" });
      await pick(id, "GROWTH");
      expect(await booked(id)).toBe(SPECIAL);
    });

    it("saves a price on Scale: it counts on Scale, and the one kept for Growth is gone", async () => {
      const id = await business();
      await pick(id, "SCALE");
      await save(id, { monthly: 400, annual: null });
      expect([await mark(id), (await page(id)).monthlyPrice]).toEqual(["SCALE", 400]);
      expect(await admin.getTenantPricing(id)).toMatchObject({
        override: { monthly: 400 },
        setAside: null,
      });
    });

    it("a business already on Scale from before: $100 for Growth in one step, Scale back at $499", async () => {
      const id = await business({ plan: "SCALE" });
      await save(id, { monthly: SPECIAL, annual: null, planKey: "GROWTH" });
      expect([await mark(id), (await page(id)).selfPay.monthly]).toEqual(["GROWTH", SCALE]);
      await pick(id, "GROWTH");
      expect(await booked(id)).toBe(SPECIAL);
    });

    it("opened the form on Growth, the business picked Scale meanwhile: saved for Growth, not refused", async () => {
      const id = await business({ monthly: null });
      await pick(id, "SCALE");
      await save(id, { monthly: SPECIAL, annual: null, planKey: "GROWTH" });
      expect([await mark(id), (await page(id)).monthlyPrice]).toEqual(["GROWTH", SCALE]);
    });

    it("the same on Core, which has no list price: it counts on Core; a database error is not taken for that", async () => {
      const id = await business();
      await pick(id, "CORE");
      const form = { monthly: undefined, annual: 900, planKey: "GROWTH" };
      await prisma.tenantSubscription.update({
        where: { tenantId: id },
        data: { priceOverridePlanKey: "GROWTH" },
      });
      const read = jest.spyOn(pricing, "resolveCatalogPricing");
      read.mockRejectedValueOnce(new Error("connection lost"));
      await expect(save(id, form)).rejects.toThrow("connection lost");
      expect((await row(id)).priceOverrideAnnual).toBeNull();
      await save(id, form);
      expect([await mark(id), (await page(id)).monthlyPrice]).toEqual(["CORE", SPECIAL]);
    });

    it("clears the price kept for Growth by naming Growth", async () => {
      const id = await business();
      await pick(id, "SCALE");
      await save(id, { monthly: null, annual: null, planKey: "GROWTH" });
      expect((await row(id)).priceOverrideMonthly).toBeNull();
    });

    it("moves it to Enterprise, which has no list price: not refused, the price goes along", async () => {
      const id = await business();
      await pick(id, "SCALE");
      await admin.updatePlan(id, { plan: "ENTERPRISE", reason: "agreed" } as any, null as any);
      expect([await mark(id), await booked(id)]).toEqual([null, SPECIAL]);
      // a price saved from a form still showing Scale is what Enterprise costs: nothing else could be
      await save(id, { monthly: 150, annual: null, planKey: "SCALE" });
      expect([await mark(id), (await page(id)).monthlyPrice]).toEqual([null, 150]);
    });

    it("moves a trial on Growth to Scale: the price goes along, as before", async () => {
      const id = await business();
      await admin.updatePlan(id, { plan: "SCALE", reason: "agreed" } as any, null as any);
      expect([await mark(id), await booked(id)]).toEqual([null, SPECIAL]);
    });

    it("records a payment by hand on Growth for a business on Scale: the price kept for Growth counts again", async () => {
      const id = await business();
      await pick(id, "SCALE");
      await admin.activateManualSubscription(
        id,
        { plan: "GROWTH", paymentMethod: "CHECK", billingPeriodDays: 30 } as any,
        null as any,
      );
      expect([(await row(id)).planKey, await booked(id)]).toEqual(["GROWTH", SPECIAL]);
    });

    it("raises Scale's list price: it reaches a business on Scale whose special price is for Growth", async () => {
      const id = await business();
      await pick(id, "SCALE");
      const card = await pay(await openPage(id));
      // the other rows of this file have no card any more
      await prisma.tenantSubscription.updateMany({
        where: { tenantId: { in: tenantIds.filter((t) => t !== id) } },
        data: { stripeSubId: null },
      });
      const edit = async (monthly: number) => {
        const { affected } = await admin.getPlanPriceImpact("SCALE", String(monthly));
        await admin.updatePlanPrices(
          "SCALE",
          { monthly, expectedAffected: affected } as any,
          null as any,
        );
      };
      await edit(549);
      try {
        expect([(await page(id)).monthlyPrice, billedCents(card), await booked(id)]).toEqual([
          549, 54900, 549,
        ]);
      } finally {
        await edit(SCALE);
      }
    });
  });
});
