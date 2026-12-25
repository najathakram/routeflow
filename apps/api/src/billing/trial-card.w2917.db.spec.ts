/**
 * W-2917 P3, against real Postgres: a business adds its card during the free trial, pays nothing today (or the one month
 * the page names) and is first charged on the 1st after its trial.
 *
 * Real: the Billing page's own routes (`SettingsBillingController`), every price, line, lock and row, and Stripe's
 * messages through `handleWebhookEvent`. Stand-in: Stripe itself and the mail transport. Throwaway `qa-*` tenants only.
 */
import { randomUUID } from "crypto";
import { PrismaClient, TenantClass, TenantStatus, UserRole } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { Pool } from "pg";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { strictFake } from "../testing/strict-fake";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { dropPublishedCatalog, ensurePublishedCatalog } from "../testing/ensure-published-catalog";
import { BillingCronService } from "./billing-cron.service";
import { BillingEventService } from "./billing-event.service";
import { BillingNotificationService } from "./billing-notification.service";
import { BillingService } from "./billing.service";
import { EntitlementsService } from "./entitlements.service";
import { FirstChargeNoticeService } from "./first-charge-notice.service";
import { PayRequestService } from "./pay-request.service";
import { PlanCatalogService } from "./plan-catalog.service";
import { PlatformPricingService } from "./platform-pricing.service";
import { ProrationService } from "./proration.service";
import { SettingsBillingController } from "./settings-billing.controller";
import { SubscriptionBillingExtras } from "./subscription-billing-extras";
import { SubscriptionMutationService } from "./subscription-mutation.service";
import { SubscriptionService } from "./subscription.service";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const SPEC = "trial-card.w2917.db.spec.ts";
/** The two trial ends the decision was made for, and a zone west of UTC. */
const DEC_31 = "2026-12-31T21:26:00.000Z";
const JAN_1 = "2027-01-01T22:53:00.000Z";
const seconds = (iso: string) => Date.parse(iso) / 1000;

describeDb("W-2917 P3: a card added during the free trial (real Postgres)", () => {
  let pool: Pool;
  let prisma: PrismaClient;
  let createdCatalogId: string | undefined;
  const run = randomUUID().slice(0, 8);
  const tenantIds: string[] = [];
  let seq = 0;

  const misses: string[] = [];
  let stripe: any;
  let billing: BillingService;
  let mutations: SubscriptionMutationService;
  let api: SettingsBillingController;
  let cardFirst: boolean;
  let notices: FirstChargeNoticeService;
  let trialMails: BillingCronService;
  let requests: PayRequestService;
  let mails: Array<{ to: string; subject: string; text: string }>;
  const pages = new Map<string, any>();
  const subs = new Map<string, any>();

  beforeAll(async () => {
    pool = new Pool({ connectionString: requireLocalDatabaseUrl() });
    prisma = new PrismaClient({ adapter: new PrismaPg(pool) } as any);
    (prisma as any).forSystem = (_reason: string, fn: (db: unknown) => unknown) => fn(prisma);
    createdCatalogId = await ensurePublishedCatalog(
      prisma,
      {
        plans: [
          { planKey: "STARTER", name: "Starter", monthlyPrice: 99 },
          { planKey: "GROWTH", name: "Growth", monthlyPrice: 249 },
        ],
        addons: [{ sku: "FORECASTING", name: "Acme forecasting", monthlyPrice: 20 }],
      },
      SPEC,
    );
    if (createdCatalogId)
      await prisma.planDefinition.create({
        data: {
          planVersionId: createdCatalogId,
          planKey: "ENTERPRISE",
          name: "Enterprise",
          monthlyPrice: null,
          isCustom: true,
          featureFlags: ["flag.api_access"],
        } as any,
      });
  });

  beforeEach(() => {
    cardFirst = false;
    pages.clear();
    subs.clear();
    mails = [];
    const sessions = {
      list: jest.fn(async ({ customer }: any) => ({
        has_more: false,
        data: [...pages.values()].filter((p) => p.customer === customer),
      })),
      expire: jest.fn(async (id: string) => Object.assign(pages.get(id), { status: "expired" })),
      create: jest.fn(async (p: any) => {
        const id = `cs_w2917p3_${run}_${seq}_${pages.size}`;
        const created = Math.floor(Date.now() / 1000);
        pages.set(id, { ...p, id, status: "open", url: `https://pay.example.test/${id}`, created });
        return pages.get(id);
      }),
    };
    misses.length = 0;
    const stripeFake = {
      isConfigured: true,
      getSubscription: jest.fn(async (id: string) => subs.get(id)),
      updateSubscription: jest.fn(async () => ({})),
      cancelSubscription: jest.fn(async () => ({})),
      getDefaultCardSummary: jest.fn(async () => ({ brand: "visa", last4: "4242" })),
      previewNextInvoice: jest.fn(async (id: string) => ({
        amount_due: subs.get(id).items.data[0].price.unit_amount,
      })),
      listOpenCustomerInvoices: jest.fn(async () => ({ rows: [], hasMore: false })),
      client: {
        checkout: { sessions },
        products: {
          retrieve: jest.fn(async (id: string) => ({ id, active: true })),
          create: jest.fn(async ({ name }: any) => ({ id: `prod_${name}` })),
          update: jest.fn(async (id: string) => ({ id })),
        },
        customers: { retrieve: jest.fn(async (id: string) => ({ id })) },
      },
    };
    stripe = strictFake(stripeFake, "stripe", misses);
    const db = prisma as any;
    const events = new BillingEventService(db);
    const catalog = new PlanCatalogService(db);
    const noop: any = { invalidate: jest.fn() };
    const planTransition: any = {
      isEnabled: async () => false,
      prepare: async () => ({ enabled: false, planAllows: null }),
      onPlanChange: async () => ({ action: "none" }),
      transactionOptions: () => undefined,
      invalidateCaches: () => undefined,
    };
    const overrides: any = { allActive: async () => new Map(), activeFor: async () => null };
    const proration = new ProrationService(db, catalog);
    const pricing = new PlatformPricingService(db, catalog, stripe);
    // a new resolver for each read: its 30 s cache would hide a write made straight to the row
    const view = {
      getSubscription: (id: string) =>
        new SubscriptionService(
          db,
          catalog,
          new EntitlementsService(db, catalog, overrides),
          {} as any,
          undefined,
          undefined,
          undefined,
          undefined,
          pricing,
        ).getSubscription(id),
    } as any;
    const flag: any = {
      isEnabled: async () => cardFirst,
      read: async () => (cardFirst ? "on" : "off"),
    };
    mutations = new SubscriptionMutationService(
      db,
      catalog,
      proration,
      view,
      noop,
      events,
      noop,
      stripe,
      { notifyUpgradeConfirmed: jest.fn() } as any,
      planTransition,
    );
    (mutations as any).cardFirst = flag;
    const notifications = new BillingNotificationService(db, {
      // the sweep reads every business of this file: keep the current one's
      sendPlatform: async (m: any) => {
        if (m.tenantId === tenantIds.at(-1)) mails.push(m);
        return { delivered: true };
      },
    } as any);
    notices = new FirstChargeNoticeService(
      db,
      notifications,
      new SubscriptionBillingExtras(db, stripe),
    );
    const none = undefined as any;
    trialMails = new BillingCronService(
      db,
      events,
      none,
      none,
      catalog,
      none,
      notifications,
      planTransition,
      stripe,
      none,
      none,
      mutations,
      view,
    );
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
      undefined,
      undefined,
      undefined,
      undefined,
      catalog,
      notices,
    );
    // one resolver with its real cache, as the app runs it
    const entitlements = new EntitlementsService(db, catalog, overrides);
    const cached = new SubscriptionService(
      db,
      catalog,
      entitlements,
      none,
      none,
      none,
      none,
      none,
      pricing,
    );
    requests = new PayRequestService(
      db,
      cached,
      none,
      billing,
      pricing,
      notifications,
      entitlements as any, // its invalidate() is the one call made
    );
    // the trailing price and coupon re-sync has its own specs
    jest
      .spyOn(billing as any, "syncStripeSubscriptionPrice")
      .mockResolvedValue({ synced: true, unchanged: true });
    jest.spyOn(billing as any, "syncCoupon").mockResolvedValue(undefined);
    api = new SettingsBillingController(view, proration, mutations, billing, {} as any, flag);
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
    await prisma.tenantAddon.deleteMany({ where });
    await prisma.tenantConfig.deleteMany({ where });
    await prisma.tenantSubscription.deleteMany({ where });
    await prisma.user.deleteMany({ where });
    await prisma.tenant.deleteMany({ where: { id: { in: tenantIds } } });
    await dropPublishedCatalog(prisma, createdCatalogId);
    await prisma.$disconnect();
    await pool.end();
  });

  const at = (iso: string) =>
    jest.useFakeTimers({
      now: new Date(iso),
      doNotFake: ["nextTick", "setImmediate", "setTimeout", "setInterval"],
    });
  async function trial(
    trialEndsAt: string,
    o: { planKey?: string; fee?: number; status?: TenantStatus } = {},
  ) {
    seq += 1;
    const slug = assertTestTenant(`qa-w2917p3-${run}-${seq}`, SPEC);
    const { id } = await prisma.tenant.create({
      data: {
        slug,
        name: slug,
        class: TenantClass.PRODUCTION,
        status: o.status ?? TenantStatus.TRIAL,
        readOnlyReason: o.status === "READ_ONLY" ? "trial_expired" : null,
        trialEndsAt: new Date(trialEndsAt),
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
        planKey: o.planKey ?? "STARTER",
        priceOverrideMonthly: o.fee ?? null,
        stripeCustomerId: `cus_w2917p3_${run}_${seq}`,
      },
    });
    return id;
  }
  const admin = (tenantId: string) =>
    ({ tenantId, sub: "u-admin", role: UserRole.TENANT_ADMIN }) as any;
  const offer = async (id: string) => (await api.getSubscription(admin(id))).selfPay as any;
  /** What the page sends: the terms it showed, copied. */
  const shownOf = (p: any) => ({
    monthly: p.monthly,
    firstFullChargeAt: p.firstFullChargeAt && new Date(p.firstFullChargeAt).toISOString(),
    checkoutLines: p.checkoutLines,
    ...(p.chargesToday != null ? { chargesToday: p.chargesToday } : {}),
  });
  const addCard = async (id: string, shown?: any) => {
    await api.createCheckout(admin(id), { shown: shown ?? shownOf(await offer(id)) } as any);
    return [...pages.values()].at(-1);
  };
  const totalToday = (p: any) =>
    p.line_items
      .filter((l: any) => !l.price_data.recurring)
      .reduce((n: number, l: any) => n + l.price_data.unit_amount * l.quantity, 0);
  /** The person finishes the page; Stripe says so (twice, as it may). */
  const finish = async (id: string, p: any, payment_status?: string) => {
    const sub = `sub_${p.id}`;
    const { trial_end, billing_cycle_anchor } = p.subscription_data;
    subs.set(sub, {
      id: sub,
      customer: p.customer,
      status: trial_end ? "trialing" : "active",
      trial_end,
      start_date: p.created,
      items: {
        data: [
          {
            id: `si_${sub}`,
            price: { unit_amount: p.line_items[0].price_data.unit_amount },
            current_period_start: p.created,
            current_period_end: trial_end ?? billing_cycle_anchor,
          },
        ],
      },
    });
    const today = totalToday(p);
    Object.assign(p, {
      status: "complete",
      subscription: sub,
      amount_total: today,
      payment_status: payment_status ?? (trial_end && today === 0 ? "no_payment_required" : "paid"),
    });
    const event = { id: `evt_${p.id}`, type: "checkout.session.completed", data: { object: p } };
    await billing.handleWebhookEvent(event as any);
    await billing.handleWebhookEvent(event as any);
    return row(id);
  };
  const row = (id: string) =>
    prisma.tenant.findUniqueOrThrow({ where: { id }, include: { subscription: true } });
  const events = async (tenantId: string, type: string) =>
    prisma.billingEvent.findMany({ where: { tenantId, type: type as any } });

  describe("what the page offers and what Stripe is asked for", () => {
    it.each([
      ["20 days left", "2027-01-12T18:00:00.000Z", "2026-12-23T18:00:00.000Z", "2027-02-01", 0],
      ["ends December 31, card December 27", DEC_31, "2026-12-27T15:00:00.000Z", "2027-01-01", 0],
      ["ends January 1, card December 27", JAN_1, "2026-12-27T15:00:00.000Z", "2027-01-01", 0],
      ["ends December 31, card December 30", DEC_31, "2026-12-30T15:00:00.000Z", "2027-02-01", 99],
      ["ends January 1, card December 30", JAN_1, "2026-12-30T15:00:00.000Z", "2027-02-01", 99],
      ["an hour before the 1st, no pause", JAN_1, "2027-01-01T11:00:00.000Z", "2027-02-01", 99],
    ])("%s", async (_what, end, now, first, today) => {
      at(now);
      const id = await trial(end);
      const shown = await offer(id);
      expect(shown).toMatchObject({
        eligible: true,
        reason: "trial_active",
        firstFullChargeAt: new Date(`${first}T12:00:00.000Z`),
        chargesToday: today,
        checkoutTotal: 99,
      });
      expect(shown.chargesTodayFor ?? null).toBe(today ? "January 2027" : null);
      const page = await addCard(id);
      expect(page.subscription_data).toEqual({ trial_end: seconds(`${first}T12:00:00Z`) });
      expect(totalToday(page)).toBe(today * 100);
      expect(page.line_items[0].price_data).toMatchObject({
        unit_amount: 9900,
        recurring: { interval: "month" },
      });
      expect(page.success_url).toContain(today ? "checkout=success" : "card=1");
      // the page never outlives Stripe's 48 hours before the first charge
      expect(page.expires_at).toBeLessThanOrEqual(page.subscription_data.trial_end - 48 * 3600);
      // pressed again, or in a second tab: the same page
      expect((await addCard(id)).id).toBe(page.id);
      expect(pages.size).toBe(1);
    });

    it("a paid add-on: the month due today is the whole month, plan and add-on", async () => {
      at("2026-12-30T15:00:00.000Z");
      const id = await trial(DEC_31);
      await prisma.tenantAddon.create({
        data: {
          tenantId: id,
          addonKey: "FORECASTING",
          sku: "FORECASTING",
          active: true,
          priceSnapshot: 0,
          quantity: 1,
        },
      });
      const shown = await offer(id);
      const page = await addCard(id);
      expect(shown.chargesToday).toBe(shown.checkoutTotal);
      expect(shown.checkoutLines).toHaveLength(2);
      expect(totalToday(page)).toBe(Math.round(shown.checkoutTotal * 100));
    });

    it("the super admin's own link follows the trial too", async () => {
      at("2026-12-27T15:00:00.000Z");
      const id = await trial(DEC_31);
      await billing.createCheckoutSession(id, { surface: "ADMIN_LINK" });
      expect([...pages.values()].at(-1).subscription_data).toEqual({
        trial_end: seconds("2027-01-01T12:00:00Z"),
      });
    });

    it("a page left open past the 72 hours never charges terms it did not show", async () => {
      at("2026-12-29T11:59:00.000Z");
      const id = await trial(DEC_31);
      const early = shownOf(await offer(id));
      const free = await addCard(id, early);
      at("2026-12-29T12:01:00.000Z");
      await expect(addCard(id, early)).rejects.toMatchObject({
        response: { code: API_ERROR_CODES.PAYMENT_TERMS_CHANGED },
      });
      const paid = await addCard(id);
      expect(paid.id).not.toBe(free.id);
      expect(pages.get(free.id).status).toBe("expired");
      expect(totalToday(paid)).toBe(9900);
    });

    it("a page opened in the trial is not reused once the trial is over", async () => {
      at("2026-12-20T15:00:00.000Z");
      const id = await trial("2026-12-20T18:00:00.000Z");
      const free = await addCard(id);
      expect(free.subscription_data).toEqual({ trial_end: seconds("2027-01-01T12:00:00Z") });
      at("2026-12-20T19:00:00.000Z");
      const paid = await addCard(id);
      expect(paid.id).not.toBe(free.id);
      expect(paid.subscription_data).toMatchObject({ proration_behavior: "create_prorations" });
      expect(await offer(id)).not.toHaveProperty("chargesToday");
    });

    it("a trial with no end date is not offered a card", async () => {
      at("2026-12-27T15:00:00.000Z");
      const id = await trial(DEC_31);
      await prisma.tenant.update({ where: { id }, data: { trialEndsAt: null } });
      expect(await offer(id)).toMatchObject({ eligible: false, reason: "trial_active" });
    });
  });

  describe("Ask to Pay promises what the page and Stripe do", () => {
    const LATER = "your card is charged on the day you add it, for the days until the next 1st.";
    const BY_28 =
      "Add your card by December 28 and nothing is charged that day. Your first charge is $100.00 on January 1. Add it later, and January is charged on the day you add your card.";
    it.each([
      ["December 26", JAN_1, "2026-12-26T15:00:00.000Z", BY_28, 0, "2027-01-01"],
      [
        "December 29, 11:59",
        DEC_31,
        "2026-12-29T11:59:00.000Z",
        "Add your card now. Your first charge is $100.00 for January, on January 1 at the latest.",
        0,
        "2027-01-01",
      ],
      [
        "December 29, 12:01",
        DEC_31,
        "2026-12-29T12:01:00.000Z",
        `Add your card by December 30 and $100.00 for January 2027 is charged that day. Your next charge is $100.00 on February 1. Add it later, and ${LATER}`,
        10_000,
        "2027-02-01",
      ],
      [
        "December 31",
        DEC_31,
        "2026-12-31T15:00:00.000Z",
        `Add your card while your trial runs and $100.00 for January 2027 is charged that day. Your next charge is $100.00 on February 1. After your trial, ${LATER}`,
        10_000,
        "2027-02-01",
      ],
    ])("asked on %s", async (_what, end, now, promise, cents, first) => {
      at(now);
      const id = await trial(end, { planKey: "ENTERPRISE", fee: 100 });
      expect((await requests.view(id)).charge).toBe(`The email says: “${promise}”`);
      expect((await requests.ask(id, "staff")).sent).toHaveLength(1);
      expect(mails[0].text).toContain(promise);
      const page = await addCard(id);
      expect(totalToday(page)).toBe(cents);
      expect(page.subscription_data).toEqual({ trial_end: seconds(`${first}T12:00:00Z`) });
      expect(page.line_items[0].price_data.unit_amount).toBe(10_000);
    });

    it("the December 26 mail holds on the last minute of December 28 and on December 30", async () => {
      at("2026-12-26T15:00:00.000Z");
      const id = await trial(JAN_1, { planKey: "ENTERPRISE", fee: 100 });
      await requests.ask(id, "staff");
      expect(mails[0].text).toContain(BY_28);
      at("2026-12-29T05:59:00.000Z"); // 23:59 on December 28 in Chicago
      expect(totalToday(await addCard(id))).toBe(0);
      at("2026-12-30T15:00:00.000Z");
      expect(totalToday(await addCard(id))).toBe(10_000);
    });

    it("asked after the trial: the days until the next 1st, then the month", async () => {
      at("2027-01-05T15:00:00.000Z");
      const id = await trial(DEC_31, { planKey: "ENTERPRISE", fee: 100 });
      await requests.ask(id, "staff");
      expect(mails[0].text).toContain(
        "Your card is charged the day you pay, for the days until the next 1st, then $100.00 on the 1st of each month.",
      );
      expect((await requests.view(id)).charge).toBe(
        "The card is charged about $86.69 today for the days until February 1, 2027, then $100.00 on the 1st of each month.",
      );
      expect((await addCard(id)).subscription_data).toMatchObject({
        proration_behavior: "create_prorations",
      });
    });

    it("suspended a moment ago: the card says so before Send, and Send says the same", async () => {
      at("2026-12-26T15:00:00.000Z");
      const id = await trial(JAN_1, { planKey: "ENTERPRISE", fee: 100 });
      expect((await requests.view(id)).blocked).toBeNull();
      await prisma.tenant.update({
        where: { id },
        data: { status: "SUSPENDED", readOnlyReason: "admin_set" },
      });
      const { blocked } = await requests.view(id);
      expect(blocked).toContain("This business is locked");
      await expect(requests.ask(id, "staff")).rejects.toMatchObject({
        response: { message: blocked },
      });
      expect(mails).toEqual([]);
    });

    it("a trial with no end date is not asked, and says what to do", async () => {
      const id = await trial(DEC_31, { planKey: "ENTERPRISE", fee: 100 });
      await prisma.tenant.update({ where: { id }, data: { trialEndsAt: null } });
      expect(await requests.view(id)).toMatchObject({
        status: "On a trial with no end date. No card saved.",
        blocked: "Set the end date first, with Extend Trial.",
      });
    });
  });

  describe("the page is finished", () => {
    it("nothing due: ACTIVE once, charged from January 1", async () => {
      at("2026-12-27T15:00:00.000Z");
      const id = await trial(DEC_31);
      const after = await finish(id, await addCard(id));
      expect(after.status).toBe("ACTIVE");
      expect(after.subscription).toMatchObject({
        planKey: "STARTER",
        nextChargeAt: new Date("2027-01-01T12:00:00.000Z"),
        periodEnd: new Date("2027-01-01T12:00:00.000Z"),
      });
      expect(await events(id, "trial.converted")).toHaveLength(1);
      expect(await offer(id)).toMatchObject({ eligible: false, reason: "live_subscription" });
      expect((await api.getSubscription(admin(id))) as any).toMatchObject({
        firstChargeAt: new Date("2027-01-01T12:00:00.000Z"),
        freeDaysEndAt: new Date("2027-01-01T12:00:00.000Z"),
      });
    });

    it("a month due today: ACTIVE, and the page names no free days", async () => {
      at("2026-12-30T15:00:00.000Z");
      const id = await trial(DEC_31);
      const after = await finish(id, await addCard(id));
      expect(after.status).toBe("ACTIVE");
      expect(after.subscription!.nextChargeAt).toEqual(new Date("2027-02-01T12:00:00.000Z"));
      expect((await api.getSubscription(admin(id))) as any).toMatchObject({
        firstChargeAt: null,
        freeDaysEndAt: new Date("2027-02-01T12:00:00.000Z"), // Stripe takes nothing before it
      });
    });

    it("a bank debit still clearing: the trial goes on until it settles", async () => {
      at("2026-12-30T15:00:00.000Z");
      const id = await trial(DEC_31);
      const page = await addCard(id);
      expect((await finish(id, page, "unpaid")).status).toBe("TRIAL");
      expect(await offer(id)).toMatchObject({ eligible: false, reason: "link_pending" });
      page.payment_status = "paid";
      await billing.handleWebhookEvent({
        id: `evt_${page.id}_paid`,
        type: "checkout.session.async_payment_succeeded",
        data: { object: page },
      } as any);
      expect((await row(id)).status).toBe("ACTIVE");
    });

    it("a bank debit whose invoice message comes before the settled page: active, dated, and mailed", async () => {
      at("2026-12-30T15:00:00.000Z");
      const id = await trial(DEC_31);
      const page = await addCard(id);
      await finish(id, page, "unpaid");
      await billing.handleWebhookEvent({
        id: `evt_${page.id}_invoice`,
        type: "invoice.payment_succeeded",
        data: {
          object: { id: `in_${page.id}`, customer: page.customer, subscription: page.subscription },
        },
      } as any);
      expect((await row(id)).status).toBe("ACTIVE");
      page.payment_status = "paid";
      await billing.handleWebhookEvent({
        id: `evt_${page.id}_paid`,
        type: "checkout.session.async_payment_succeeded",
        data: { object: page },
      } as any);
      const after = await row(id);
      expect(after.status).toBe("ACTIVE");
      expect(after.subscription!.nextChargeAt).toEqual(new Date("2027-02-01T12:00:00.000Z"));
      expect(mails.map((m) => m.subject)).toEqual([expect.stringMatching(/^Card added/)]);
    });

    it("cancelled in the free days: Stripe is told, and nothing is charged", async () => {
      at("2026-12-27T15:00:00.000Z");
      const id = await trial(DEC_31);
      const { subscription } = await finish(id, await addCard(id));
      await mutations.cancel(id);
      expect(stripe.updateSubscription).toHaveBeenCalledWith(subscription!.stripeSubId, {
        cancel_at_period_end: true,
      });
      expect((await row(id)).subscription).toMatchObject({ cancelAtPeriodEnd: true });
      // still named, so the page can say that nothing will be charged; and no mail announces a charge
      expect((await api.getSubscription(admin(id))) as any).toMatchObject({
        cancelAtPeriodEnd: true,
        firstChargeAt: new Date("2027-01-01T12:00:00.000Z"),
      });
      mails = [];
      at("2026-12-31T15:00:00.000Z");
      await notices.sweep();
      expect(mails).toEqual([]);
    });
  });

  describe("the mails", () => {
    const said = () => mails.map((m) => m.subject.replace(/ — .*/, ""));
    const sweepAt = async (iso: string) => {
      at(iso);
      await notices.sweep();
    };

    it("card saved: at once, then 7 days and 1 day before, each once", async () => {
      at("2026-12-20T15:00:00.000Z");
      const id = await trial(DEC_31, { planKey: "ENTERPRISE", fee: 100 });
      await finish(id, await addCard(id));
      expect(said()).toEqual(["Card added"]);
      expect(mails[0].text).toContain(
        "Your first charge is $100.00 on January 1, 2027, to the card ending in 4242.",
      );
      expect(mails[0].text).toContain("cancel your plan before that day");
      await sweepAt("2026-12-24T12:30:00.000Z");
      expect(mails).toHaveLength(1);
      await sweepAt("2026-12-25T13:00:00.000Z");
      await sweepAt("2026-12-25T14:00:00.000Z");
      expect(mails).toHaveLength(2);
      await sweepAt("2026-12-31T13:00:00.000Z");
      await sweepAt("2026-12-31T14:00:00.000Z");
      await sweepAt("2027-01-01T13:00:00.000Z");
      expect(said()).toEqual([
        "Card added",
        "Your first charge is on January 1, 2027",
        "Your first charge is on January 1, 2027",
      ]);
    });

    it.each([
      ["READ_ONLY", null, 2],
      ["SUSPENDED", null, 2],
      ["READ_ONLY", new Date("2026-12-22T00:00:00.000Z"), 0],
    ] as const)(
      "%s after the card was saved, payments paused %s: %s more mails",
      async (status, pausedAt, more) => {
        at("2026-12-20T15:00:00.000Z");
        const id = await trial(DEC_31);
        await finish(id, await addCard(id));
        mails = [];
        await prisma.tenant.update({ where: { id }, data: { status } });
        await prisma.tenantSubscription.update({ where: { tenantId: id }, data: { pausedAt } });
        await sweepAt("2026-12-25T13:00:00.000Z");
        await sweepAt("2026-12-31T13:00:00.000Z");
        expect(mails).toHaveLength(more);
        for (const m of mails) {
          expect(m.text).toContain("To stop it, contact RouteFlow support before that day.");
        }
      },
    );

    it("fewer than 7 days left: the first mail and the 1-day mail only", async () => {
      at("2026-12-25T18:00:00.000Z");
      const id = await trial(DEC_31);
      await finish(id, await addCard(id));
      await sweepAt("2026-12-25T19:00:00.000Z");
      expect(mails).toHaveLength(1);
      await sweepAt("2026-12-31T13:00:00.000Z");
      expect(mails).toHaveLength(2);
    });

    it("a month paid today: the mail names the next charge, not a first one", async () => {
      at("2026-12-30T15:00:00.000Z");
      const id = await trial(DEC_31);
      await finish(id, await addCard(id));
      expect(mails[0].text).toContain("Your next charge is $99.00 on February 1, 2027");
    });

    it("the free days made longer at Stripe: the charge date and the mails follow", async () => {
      at("2026-12-20T15:00:00.000Z");
      const id = await trial(DEC_31);
      const { subscription } = await finish(id, await addCard(id));
      const stored = subs.get(subscription!.stripeSubId!);
      stored.trial_end = seconds("2027-02-01T12:00:00Z");
      stored.cancel_at_period_end = false;
      await billing.handleWebhookEvent({
        id: `evt_moved_${id}`,
        type: "customer.subscription.updated",
        data: { object: { id: stored.id, customer: stored.customer } },
      } as any);
      await sweepAt("2026-12-25T13:00:00.000Z");
      expect(mails).toHaveLength(1);
      await sweepAt("2027-01-25T13:00:00.000Z");
      expect(mails).toHaveLength(2);
    });

    it("the day this goes live the hourly job mails nobody", async () => {
      // as the live rows are: trials with no card, and card payers from before, one of them with free days at Stripe
      const noCard = await trial(DEC_31);
      const payer = await trial(DEC_31, { status: "ACTIVE" });
      const freeDays = await trial(DEC_31, { status: "ACTIVE" });
      for (const id of [payer, freeDays]) {
        await prisma.tenantSubscription.update({
          where: { tenantId: id },
          data: { stripeSubId: `sub_before_${id}` },
        });
      }
      const customer = (await row(freeDays)).subscription!.stripeCustomerId;
      const id = `sub_before_${freeDays}`;
      const trial_end = seconds("2027-01-01T12:00:00Z");
      subs.set(id, { id, customer, status: "trialing", trial_end, items: { data: [] } });
      await billing.handleWebhookEvent({
        id: `evt_before_${id}`,
        type: "customer.subscription.updated",
        data: { object: { id, customer } },
      } as any);
      await sweepAt("2026-12-25T13:00:00.000Z");
      await sweepAt("2026-12-31T13:00:00.000Z");
      expect(
        await prisma.billingNotificationLog.count({
          where: { tenantId: { in: [noCard, payer, freeDays] } },
        }),
      ).toBe(0);
    });

    it.each([
      ["the ordinary link", { paidThrough: "2027-03-01T12:00:00.000Z" }],
      ["the invoiced-by-hand link", { catchup: "prepaid" }],
    ])(
      "paid ahead by hand, then a card saved (%s): the same three mails",
      async (_link, metadata) => {
        at("2026-12-20T15:00:00.000Z");
        const id = await trial("2026-11-30T12:00:00.000Z", { status: "ACTIVE" });
        await prisma.tenantSubscription.update({
          where: { tenantId: id },
          data: { externalPayment: true },
        });
        // how each link starts on the paid-through date has its own specs: here the page is finished
        const page = {
          id: `cs_hand_${run}_${seq}`,
          customer: (await row(id)).subscription!.stripeCustomerId,
          created: seconds("2026-12-20T14:59:00Z"),
          line_items: [{ quantity: 1, price_data: { unit_amount: 9900, recurring: {} } }],
          subscription_data: { trial_end: seconds("2027-03-01T12:00:00Z") },
          metadata: { tenantId: id, planKey: "STARTER", interval: "month", ...metadata },
        };
        pages.set(page.id, page);
        await finish(id, page);
        expect(mails[0].text).toContain("Your next charge is $99.00 on March 1, 2027");
        await sweepAt("2027-02-22T13:00:00.000Z");
        await sweepAt("2027-02-28T13:00:00.000Z");
        await sweepAt("2027-02-28T14:00:00.000Z");
        expect(said()).toEqual([
          "Card added",
          "Your next charge is on March 1, 2027",
          "Your next charge is on March 1, 2027",
        ]);
      },
    );

    it.each([
      [100, "Add Your Card: https://www.routeflow.info/settings/billing?card=add"],
      [undefined, "Choose a plan: https://www.routeflow.info/settings/billing"],
    ])("Your trial ends, a custom plan with special price %s: %s", async (fee, button) => {
      at("2026-12-25T10:00:00.000Z");
      await trial(DEC_31, { planKey: "ENTERPRISE", fee });
      await trialMails.warnTrialsEnding();
      at("2026-12-31T10:00:00.000Z");
      await trialMails.warnTrialsEnding();
      expect(said()).toEqual(["Your trial ends in 7 days", "Your trial ends tomorrow"]);
      for (const m of mails) {
        expect(m.text.trimEnd().endsWith(button)).toBe(true);
        expect(/card/i.test(m.text)).toBe(fee != null);
      }
    });

    it("no amount from Stripe: no mail yet, and the next pass sends it", async () => {
      at("2026-12-20T15:00:00.000Z");
      const id = await trial(DEC_31);
      stripe.previewNextInvoice.mockRejectedValueOnce(new Error("Stripe is away"));
      await finish(id, await addCard(id));
      expect(mails).toHaveLength(0);
      await sweepAt("2026-12-20T16:00:00.000Z");
      expect(said()).toEqual(["Card added"]);
    });
  });

  describe("a custom plan with no list price (Enterprise)", () => {
    it("without a special price: not offered, reason no_price", async () => {
      at("2026-12-27T15:00:00.000Z");
      const id = await trial(DEC_31, { planKey: "ENTERPRISE" });
      expect(await offer(id)).toMatchObject({ eligible: false, reason: "no_price" });
    });

    it.each([
      [DEC_31, "2026-12-27T15:00:00.000Z", "2027-01-01", 0],
      [JAN_1, "2026-12-27T15:00:00.000Z", "2027-01-01", 0],
      [DEC_31, "2026-12-30T15:00:00.000Z", "2027-02-01", 100],
    ])(
      "$100.00 a month, trial to %s, card %s: first charge %s, and it keeps everything it had",
      async (end, now, first, today) => {
        at(now);
        const id = await trial(end, { planKey: "ENTERPRISE", fee: 100 });
        const before = (await api.getSubscription(admin(id))) as any;
        expect(before.selfPay).toMatchObject({
          eligible: true,
          reason: "trial_active",
          monthly: 100,
          checkoutTotal: 100,
          chargesToday: today,
          firstFullChargeAt: new Date(`${first}T12:00:00.000Z`),
        });
        const page = await addCard(id);
        expect(page.line_items[0].price_data.unit_amount).toBe(10000);
        expect(totalToday(page)).toBe(today * 100);
        const after = await finish(id, page);
        expect(after.status).toBe("ACTIVE");
        expect(after.subscription!.planKey).toBe("ENTERPRISE");
        expect(Number(after.subscription!.priceOverrideMonthly)).toBe(100);
        const now2 = (await api.getSubscription(admin(id))) as any;
        expect(now2).toMatchObject({ planKey: "ENTERPRISE", monthlyPrice: 100 });
        expect(now2.flags).toEqual(before.flags);
        expect(before.flags.length).toBeGreaterThan(0);
      },
    );
  });

  describe.each([false, true])("a plan picked in the trial (card-first %s)", (on) => {
    beforeEach(() => {
      cardFirst = on;
      at("2026-12-24T15:00:00.000Z"); // the day of the "Your trial ends in 7 days" mail
    });
    const pick = async (id: string, planKey = "GROWTH") => {
      const quote = (await api.quote(admin(id), { planKey, cycle: "MONTHLY" } as any)) as any;
      expect(quote.change.action).toBe("SUBSCRIBE");
      await api.subscribe(admin(id), { planKey, cycle: "MONTHLY" } as any);
      return row(id);
    };

    it("keeps the trial and its end, and the card step is offered for that plan", async () => {
      const id = await trial(DEC_31);
      const after = await pick(id);
      expect(after).toMatchObject({ status: "TRIAL", trialEndsAt: new Date(DEC_31) });
      expect(after.subscription).toMatchObject({
        planKey: "GROWTH",
        periodEnd: null,
        trialConvertedAt: null,
      });
      expect(await events(id, "trial.converted")).toHaveLength(0);
      const booked = (await prisma.billingEvent.findMany({ where: { tenantId: id } })).map((e) =>
        Number(e.amountDelta ?? 0),
      );
      expect(booked.filter((n) => n !== 0)).toEqual([]);
      const shown = await offer(id);
      expect(shown).toMatchObject({ eligible: true, reason: "trial_active", chargesToday: 0 });
      // picked again, or another plan: still no refusal
      expect((await pick(id)).status).toBe("TRIAL");
      expect((await pick(id, "STARTER")).subscription!.planKey).toBe("STARTER");
      expect((await finish(id, await addCard(id))).status).toBe("ACTIVE");
    });

    it("an add-on named with the pick stays free in the trial and is billed with the card", async () => {
      const id = await trial(DEC_31);
      await api.subscribe(admin(id), {
        planKey: "GROWTH",
        cycle: "MONTHLY",
        addons: [{ sku: "FORECASTING", quantity: 1 }],
      } as any);
      const addon = await prisma.tenantAddon.findFirstOrThrow({ where: { tenantId: id } });
      expect(addon.active).toBe(true);
      expect(Number(addon.priceSnapshot)).toBe(0);
      expect((await offer(id)).checkoutLines).toHaveLength(2);
    });
  });

  it("a trial that already ended: a plan pick is as before (switch off: ACTIVE)", async () => {
    at("2027-01-05T15:00:00.000Z");
    const id = await trial(DEC_31, { status: TenantStatus.READ_ONLY });
    await api.subscribe(admin(id), { planKey: "GROWTH", cycle: "MONTHLY" } as any);
    expect((await row(id)).status).toBe("ACTIVE");
  });

  it("W-3011: a Stripe message that names only the customer drops the stored card", async () => {
    const id = await trial(DEC_31);
    const sub = await prisma.tenantSubscription.findFirstOrThrow({ where: { tenantId: id } });
    const extras = new SubscriptionBillingExtras(prisma as any, stripe);
    const last4 = async () => (await extras.read(id, sub)).paymentMethodSummary?.last4;

    expect(await last4()).toBe("4242");
    stripe.getDefaultCardSummary.mockResolvedValue({ brand: "visa", last4: "1881" });
    expect(await last4()).toBe("4242"); // the stored answer
    await extras.forgetForStripeEvent({
      data: { object: { object: "customer", id: sub.stripeCustomerId } },
    });
    expect(await last4()).toBe("1881");
  });
});
