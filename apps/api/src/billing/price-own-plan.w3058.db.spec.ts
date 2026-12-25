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
  const run = randomUUID().slice(0, 8);
  const tenantIds: string[] = [];
  let seq = 0;

  const misses: string[] = [];
  const pages = new Map<string, any>();
  const cards = new Map<string, any>();
  let mails: Array<{ to: string; subject: string; text: string }>;
  let cardFirst: boolean;
  let billing: BillingService;
  let mutations: SubscriptionMutationService;
  let pricing: PlatformPricingService;
  let api: SettingsBillingController;
  let admin: PlatformAdminService;
  let cron: BillingCronService;
  let scheduled: ScheduledPriceChangeService;

  beforeAll(async () => {
    pool = new Pool({ connectionString: requireLocalDatabaseUrl() });
    prisma = new PrismaClient({ adapter: new PrismaPg(pool) } as any);
    (prisma as any).forSystem = (_reason: string, fn: (db: unknown) => unknown) => fn(prisma);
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
    // These rows name exact figures: a catalog someone else published would make them mean nothing.
    if (!createdCatalogId) throw new Error("run on a database with no published catalog");
    await prisma.planDefinition.create({
      data: {
        planVersionId: createdCatalogId,
        planKey: "ENTERPRISE",
        name: "Enterprise",
        monthlyPrice: null,
        isCustom: true,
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
        updateSubscription: jest.fn(async (id: string, params: any, opts: any) => {
          const { fake, ...facts } = cards.get(id);
          return { ...(await fake.updateSubscription(id, params, opts ?? {})), ...facts };
        }),
        cancelSubscription: jest.fn(async () => ({})),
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
    );
    const card = { fake, id: sub, customer: p.customer, trial_end, start_date: p.created };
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
    const next = new Date("2027-02-01T12:00:00.000Z");
    card.fake.state.items[0].current_period_end = next.getTime() / 1000;
    await prisma.tenantSubscription.update({ where: { tenantId: id }, data: { periodEnd: next } });
  };
  const booked = async (id: string) => Number((await row(id)).basePriceSnapshot);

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
  });
});
