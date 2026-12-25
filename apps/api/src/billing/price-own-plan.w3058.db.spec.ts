/**
 * W-3058, against real Postgres: a special price counts only on the plan it was set for. A trial on Growth ($249) holding
 * $100 that picks Scale pays Scale's list price on every number, and gets its $100 back when it picks Growth again.
 *
 * Real: the Billing page's routes, the back office's plan and price saves, the nightly job, every price, lock and row, and
 * Stripe's messages through `handleWebhookEvent`. Stand-in: Stripe itself (stateful, so what the card is billed can be read)
 * and the mail transport. Throwaway `qa-*` tenants only.
 */
import { randomUUID } from "crypto";
import { PrismaClient, TenantClass, TenantStatus, UserRole } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { Pool } from "pg";
import { _resetLockPoolForTests } from "../common/db-locks";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { PlatformAdminService } from "../platform-admin/platform-admin.service";
import { dropPublishedCatalog, ensurePublishedCatalog } from "../testing/ensure-published-catalog";
import { fakeStripeSubscription } from "../testing/fake-stripe-subscription";
import { strictFake } from "../testing/strict-fake";
import { BillingCronService } from "./billing-cron.service";
import { BillingEventService } from "./billing-event.service";
import { BillingNotificationService } from "./billing-notification.service";
import { BillingService } from "./billing.service";
import { EntitlementsService } from "./entitlements.service";
import { MrrService } from "./mrr.service";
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
  let cardFirst: boolean;
  let billing: BillingService;
  let mutations: SubscriptionMutationService;
  let pricing: PlatformPricingService;
  let api: SettingsBillingController;
  let admin: PlatformAdminService;
  let cron: BillingCronService;
  let scheduled: ScheduledPriceChangeService;
  let extras: SubscriptionBillingExtras;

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
        retrieveSubscriptionWithDiscounts: jest.fn((id: string) => stripe.getSubscription(id)),
        updateSubscription: jest.fn(async (id: string, params: any, opts: any) => {
          const { fake, ...facts } = cards.get(id);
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
        const says = (from: number, to: number) =>
          expect.stringMatching(
            new RegExp(`from \\$${from}\\.00 to \\$${to}\\.00 on February 1, 2027`),
          );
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
          expect(priceMails()).toEqual([says(SCALE, STARTER)]);
          await renew();
          expect(await pays(id, card)).toEqual(all("STARTER", STARTER));
        });

        it("a price saved for Growth while Growth waits: the mail says $249 to $200, and $200 is charged", async () => {
          const { id, card } = await paying({ plan: "SCALE", monthly: null }, SCALE);
          await moves(id, "GROWTH", GROWTH);
          await save(id, { monthly: 200, annual: null, planKey: "GROWTH" });
          expect(priceMails()).toEqual([says(GROWTH, 200)]);
          expect([await nextCharge(id), await pays(id, card)]).toEqual([200, all("SCALE", SCALE)]);
          await renew();
          expect(await pays(id, card)).toEqual(all("GROWTH", 200));
        });

        it("the platform admin's own move takes the price along: the mail says $400 to $420, and $420 is charged", async () => {
          const { id, card } = await paying({ plan: "SCALE", monthly: 400 }, 400);
          await adminMoves(id, "GROWTH");
          expect(await adminReads(id)).toBeNull();
          await save(id, { monthly: 420, annual: null, planKey: "SCALE" });
          expect(priceMails()).toEqual([says(400, 420)]);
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
            expect(priceMails()).toEqual([says(GROWTH, 400)]);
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
            expect(priceMails()).toEqual([says(SPECIAL, due)]);
            await renew();
            expect(await pays(id, card)).toEqual(all(plan, due));
          },
        );

        it("mailed $249, then $499, a price of $300 saved for Growth: its own move there is mailed again, at $300", async () => {
          const { id, card } = await paying({ plan: "SCALE", monthly: null }, SCALE);
          await moves(id, "GROWTH", GROWTH);
          await adminMoves(id, "SCALE");
          expect(priceMails()).toEqual([says(GROWTH, SCALE)]);
          await save(id, { monthly: 300, annual: null, planKey: "GROWTH" });
          await moves(id, "GROWTH", 300, 300); // reads the last mail
          await renew();
          expect(await pays(id, card)).toEqual(all("GROWTH", 300));
        });

        it("mailed $99, then $100 when the platform admin took the move over: its own move again is mailed at $99", async () => {
          const { id, card } = await paying();
          await moves(id, "STARTER", STARTER);
          await adminMoves(id, "STARTER");
          expect(priceMails()).toEqual([says(STARTER, SPECIAL)]);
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

        it("a coupon covers everything and the platform admin takes its move over: $249 to $400, charged once the coupon goes", async () => {
          const { id, card } = await paying({ plan: "SCALE", monthly: 400 }, 400);
          const coupon = (couponFull: boolean) =>
            prisma.tenantSubscription.update({ where: { tenantId: id }, data: { couponFull } });
          await moves(id, "GROWTH", GROWTH);
          await coupon(true);
          await adminMoves(id, "GROWTH");
          expect(priceMails()).toEqual([says(GROWTH, 400)]);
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
            expect(priceMails()).toEqual([says(SCALE, due)]);
            await renew();
            expect(await pays(id, card)).toEqual(all("GROWTH", due));
          },
        );

        it("it keeps Growth at $249, the platform admin schedules Starter and undoes it: each mail starts from the last one", async () => {
          const { id, card } = await paying({ monthly: null }, GROWTH);
          await moves(id, "STARTER", STARTER);
          await api.resume(user(id));
          jest.setSystemTime(new Date("2027-01-06T15:00:00.000Z"));
          await adminMoves(id, "STARTER");
          expect(priceMails()).toEqual([says(GROWTH, STARTER)]);
          jest.setSystemTime(new Date("2027-01-07T15:00:00.000Z"));
          await adminMoves(id, "GROWTH");
          expect(priceMails()).toEqual([says(GROWTH, STARTER), says(STARTER, GROWTH)]);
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
            const today =
              /changes today from \$249\.00 to \$499\.00\.\s+Your next invoice includes a part-month/;
            expect(priceMails()).toEqual(monthly ? [] : [expect.stringMatching(today)]);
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
          expect(priceMails()).toEqual([says(GROWTH, STARTER)]);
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
          expect(await adminReads(id)).toBeNull();
          await save(id, { monthly: 420, annual: 4200, planKey: "SCALE" });
          expect(priceMails()).toEqual([
            expect.stringMatching(/yearly price changes from \$4,000\.00 to \$4,200\.00/),
          ]);
          jest.setSystemTime(new Date("2027-01-31T18:00:00.000Z"));
          await scheduled.applyDue();
          expect([await nextCharge(id), billedCents(card)]).toEqual([4200, 420000]);
        });

        describe("W-3090: the back office moves the plan of a business that made no move itself", () => {
          const later = (day: number) =>
            jest.setSystemTime(new Date(`2027-01-${String(day).padStart(2, "0")}T15:00:00.000Z`));
          const today = (from: number, to: number) =>
            expect.stringMatching(
              new RegExp(
                `changes today from \\$${from}\\.00 to \\$${to}\\.00\\.\\s+Your next invoice includes a part-month`,
              ),
            );
          const patch = (id: string, data: Record<string, unknown>) =>
            prisma.tenantSubscription.update({ where: { tenantId: id }, data });

          it("scheduled, saved again, altered, cleared: one true mail for each change", async () => {
            const { id, card } = await paying({ plan: "SCALE", monthly: null }, SCALE);
            await adminMoves(id, "GROWTH");
            expect(priceMails()).toEqual([says(SCALE, GROWTH)]);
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
            expect(priceMails()).toEqual([
              says(SCALE, GROWTH),
              says(GROWTH, STARTER),
              says(STARTER, SCALE),
            ]);
            await renew();
            expect(await pays(id, card)).toEqual(all("SCALE", SCALE));
          });

          it("moved up at once, saved twice, and back: today with a part-month difference, then February 1", async () => {
            const { id, card } = await paying({ monthly: null }, GROWTH);
            await adminMoves(id, "SCALE");
            later(6);
            await adminMoves(id, "SCALE");
            expect(priceMails()).toEqual([today(GROWTH, SCALE)]);
            later(7);
            await adminMoves(id, "GROWTH");
            expect(priceMails()).toEqual([today(GROWTH, SCALE), says(SCALE, GROWTH)]);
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

          it("moved up at once while its own move to Starter waits: today from $249, as Stripe is told", async () => {
            const { id, card } = await paying({ monthly: null }, GROWTH);
            await moves(id, "STARTER", STARTER);
            later(6);
            await adminMoves(id, "SCALE");
            expect(priceMails()).toEqual([today(GROWTH, SCALE)]);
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
            expect(priceMails()).toEqual([says(STARTER, 240)]);
            await renew();
            expect(await pays(id, card)).toEqual(all("SCALE", 240));
          });

          it("past due at Stripe: nothing is prorated, so the mail says February 1", async () => {
            const { id, card } = await paying({ monthly: null }, GROWTH);
            card.fake.state.status = "past_due";
            await adminMoves(id, "SCALE");
            expect(priceMails()).toEqual([says(GROWTH, SCALE)]);
            expect(card.fake.updateSubscription.mock.calls.at(-1)?.[1].proration_behavior).toBe(
              "none",
            );
          });

          it("a card saved in the free days: the first charge of January 1 is the one that changes", async () => {
            const id = await business({ monthly: null });
            await pay(await openPage(id));
            await adminMoves(id, "SCALE");
            expect(priceMails()).toEqual([
              expect.stringContaining("from $249.00 to $499.00 on January 1, 2027"),
            ]);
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
            expect(priceMails()).toEqual([
              expect.stringContaining(
                "Your yearly price changes today from $2,490.00 to $4,990.00.",
              ),
            ]);
            expect(billedCents(card)).toBe(SCALE * 1000);
          });

          describe("a move the platform admin scheduled before this change, never mailed", () => {
            const unmailed = async () => {
              const made = await paying({ plan: "SCALE", monthly: null }, SCALE);
              await adminMoves(made.id, "GROWTH");
              await prisma.billingNotificationLog.deleteMany({
                where: { tenantId: made.id, milestone: "FEE_CHANGED" },
              });
              mails.length = 0;
              later(6);
              return made;
            };
            it.each<[string, string, unknown[]]>([
              ["cleared: it never heard of another price, no mail", "SCALE", []],
              ["altered: from the price it pays", "STARTER", [says(SCALE, STARTER)]],
              ["saved again: told now", "GROWTH", [says(SCALE, GROWTH)]],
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
              expect(priceMails()).toEqual([says(GROWTH, 420)]);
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
                /changes today from \$249\.00 to \$499\.00\. That is the price before your coupon\.\s+Your next invoice includes a part-month/,
              ),
            ]);
          });

          const down = async (save: () => Promise<unknown>) => {
            mailDown = true;
            await save().finally(() => (mailDown = false));
          };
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
            ])("mailed $249, then %s, then cleared: from $249 to $499", async (_n, changes) => {
              const { id, card } = await paying({ plan: "SCALE", monthly: null }, SCALE);
              await adminMoves(id, "GROWTH");
              later(6);
              try {
                await changes(id);
                later(7);
                mails.length = 0;
                await adminMoves(id, "SCALE");
                expect(priceMails()).toEqual([says(GROWTH, SCALE)]);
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
              expect(priceMails()).toEqual([says(SCALE, GROWTH)]);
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
              expect(priceMails()).toEqual([says(GROWTH, SCALE)]);
            });

            it.each<[string, number | null, string, number, number]>([
              ["changed to Starter", null, "STARTER", GROWTH, STARTER],
              ["taken over at its $420", 420, "GROWTH", GROWTH, 420],
              ["cleared", null, "SCALE", GROWTH, SCALE],
            ])(
              "its own move to Growth, %s with the mail down, saved again: mailed",
              async (_n, special, plan, from, to) => {
                const { id } = await paying({ plan: "SCALE", monthly: special }, special ?? SCALE);
                await moves(id, "GROWTH", GROWTH);
                later(6);
                await down(() => adminMoves(id, plan));
                later(7);
                await adminMoves(id, plan);
                later(8);
                await adminMoves(id, plan);
                expect(priceMails()).toEqual([says(from, to)]);
              },
            );

            it("its own move from before its price was kept on the event: that plan's price while it waits", async () => {
              const { id } = await paying({ plan: "SCALE", monthly: null }, SCALE);
              await moves(id, "GROWTH", GROWTH);
              const event = await prisma.billingEvent.findFirstOrThrow({
                where: { tenantId: id, type: "plan.downgrade_scheduled" },
              });
              const { monthly, ...before } = event.payload as Record<string, any>;
              expect(monthly).toBe(GROWTH);
              await prisma.billingEvent.update({
                where: { id: event.id },
                data: { payload: before },
              });
              later(6);
              await adminMoves(id, "SCALE");
              expect(priceMails()).toEqual([says(GROWTH, SCALE)]);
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
              expect(priceMails()).toEqual([
                expect.stringMatching(
                  /Your monthly price is now \$499\.00\.\s+Your next invoice includes a part-month/,
                ),
              ]);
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
              expect(priceMails()).toEqual([says(SCALE, GROWTH), says(GROWTH, SCALE)]);
            });
          });

          describe("the hours between the renewal and the nightly job", () => {
            const march = (from: number, to: number) =>
              expect.stringContaining(`from $${from}.00 to $${to}.00 on March 1, 2027`);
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
            ])("$249 is paid, then %s: from $249", async (_n, plan, to) => {
              for (const mailed of [true, false]) {
                jest.setSystemTime(new Date(NOW));
                const { id, card } = await renewed(mailed);
                await adminMoves(id, plan);
                expect(priceMails()).toEqual([march(GROWTH, to)]);
                await renewMarch();
                expect(billedCents(card)).toBe(to * 100);
              }
            });

            it("saved again, twice: no mail; cleared after that: from $249 to $499", async () => {
              const { id } = await renewed();
              await adminMoves(id, "GROWTH");
              jest.setSystemTime(new Date("2027-02-01T15:00:00.000Z"));
              await adminMoves(id, "GROWTH");
              expect(priceMails()).toEqual([]);
              jest.setSystemTime(new Date("2027-02-01T16:00:00.000Z"));
              await adminMoves(id, "SCALE");
              expect(priceMails()).toEqual([march(GROWTH, SCALE)]);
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
                  "Your monthly price changes to $249.00 on February 1, 2027. That is the price before your coupons.",
                ),
              ]);
              expect(priceMails()[0]).not.toContain("$499");
              card.discounts = [card.discounts[2], card.discounts[0]];
              later(6);
              await adminMoves(id, "STARTER");
              expect(priceMails()[1]).toEqual(says(GROWTH, STARTER));
              expect(priceMails()[1]).toContain(BEFORE_COUPON);
              card.discounts = [card.discounts[0]];
              later(7);
              await adminMoves(id, "GROWTH");
              expect(priceMails()[2]).toContain(CHARGED);
            });

            it("the card still pays $199 after the list price rose: from $199, now and on the day", async () => {
              const { id, card } = await paying({ monthly: null }, GROWTH);
              card.fake.state.items[0].price.unit_amount = 19900;
              await adminMoves(id, "GROWTH");
              expect(priceMails()).toEqual([]);
              await adminMoves(id, "STARTER");
              expect(priceMails()).toEqual([says(199, STARTER)]);
              later(6);
              await adminMoves(id, "GROWTH");
              expect(priceMails()[1]).toEqual(says(STARTER, 199));
              later(7);
              await adminMoves(id, "SCALE");
              expect(priceMails()[2]).toEqual(today(199, SCALE));
            });

            it("a yearly card stays on Scale's $4,990 after its move to Growth ran: from what it pays", async () => {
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
              expect(priceMails()).toEqual([
                expect.stringContaining("price changes today from $4,990.00 to $3,990.00."),
              ]);
            });

            it("Stripe cannot be read: saved, and the mail leaves out what the card paid", async () => {
              const { id } = await paying({ plan: "SCALE", monthly: null }, SCALE);
              const { stripe } = admin as any;
              stripe.retrieveSubscriptionWithDiscounts.mockRejectedValue(new Error("timed out"));
              await adminMoves(id, "GROWTH");
              expect((await row(id)).downgradeToPlanKey).toBe("GROWTH");
              expect(priceMails()).toEqual([
                expect.stringContaining(
                  "Your monthly price changes to $249.00 on February 1, 2027.",
                ),
              ]);
              later(6);
              await adminMoves(id, "STARTER");
              expect(priceMails()[1]).toEqual(says(GROWTH, STARTER));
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

          // Mail failures, saves without a mail, list price edits and the hours before the nightly job: whatever came
          // before, a plan save whose mail goes out leaves the business told what its card pays.
          it.each([
            ["before the renewal", false],
            ["renewed, the nightly job not yet run", true],
          ])(
            "40 random series, %s: the last price told is the card's price",
            async (_n, gap) => {
              let seed = gap ? 1309 : 3090;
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
                mails.length = 0;
                let told = special ?? GROWTH;
                const done: string[] = [];
                const read = (from: number) => {
                  for (const m of mails.slice(from)) {
                    const figure = m.text.match(
                      /(?: to |it is | is | is now )\$([\d,.]+\d)(?: on | a month|\.)/,
                    );
                    if (figure) told = Number(figure[1].replace(",", ""));
                  }
                };
                const act = async (what: string) => {
                  const sub = await row(id);
                  const plan = pickOf(plans);
                  const [at, on] = [plans.indexOf(plan), plans.indexOf(sub.planKey)];
                  const waits = sub.downgradeToPlanKey;
                  const unheard = pickOf([true, false]);
                  done.push(`${what} ${plan}${unheard ? " unheard" : ""}`);
                  seen.add(what);
                  const before = mails.length;
                  if (what === "admin") {
                    if (unheard) await down(() => adminMoves(id, plan));
                    else await adminMoves(id, plan);
                  } else if (what === "price") {
                    // with nothing waiting, a price saved without a mail stays untold: the back office chose that
                    const how = !waits || !unheard ? {} : pickOf([{ notify: false }, null]);
                    const planKey = waits ? pickOf([sub.planKey, waits]) : sub.planKey;
                    const dto = { monthly: pickOf([150, 310]), annual: null, planKey };
                    if (how) await save(id, { ...dto, ...how });
                    else await down(() => save(id, dto));
                  } else if (what === "list" && plan !== sub.planKey) {
                    await list(plan, pickOf([prices[at], prices[at] + 30]));
                  } else if (what === "keep" && waits) await api.resume(user(id));
                  else if (what === "own" && at < on)
                    await api.downgrade(user(id), { targetPlanKey: plan } as any);
                  else if (what === "own" && at > on) {
                    await api.upgrade(user(id), { planKey: plan } as any);
                    told = (await pricing.resolveTenantPricing(id)).monthly; // its own page said so
                  }
                  read(before);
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
                    await act(pickOf(["admin", "price", "list"]));
                    jest.setSystemTime(new Date("2027-02-01T15:00:00.000Z"));
                  } else later(10);
                  const last = pickOf(plans);
                  done.push(`last ${last}`);
                  const before = mails.length;
                  await adminMoves(id, last);
                  read(before);
                  if (gap) {
                    jest.setSystemTime(new Date("2027-02-02T02:00:00.000Z"));
                    await cron.applyScheduledDowngrades();
                    await renewMarch();
                  } else await renew();
                  expect({ round, done, special, card: billedCents(card) / 100 }).toEqual({
                    round,
                    done,
                    special,
                    card: told,
                  });
                } finally {
                  for (const [n, plan] of plans.entries()) await list(plan, prices[n]);
                }
              }
              expect([...seen].sort()).toEqual(["admin", "keep", "list", "own", "price"]);
            },
            400_000,
          );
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
