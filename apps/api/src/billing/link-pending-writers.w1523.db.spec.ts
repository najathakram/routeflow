/**
 * W-1523 (SA-1332 follow-up) - the four base-item writers refuse a link-pending subscription, against real Postgres.
 *
 * While a bank-debit checkout's unpaid completion has written its LINKED audit marker (and no APPLIED / UNLINKED has
 * ended it), the subscription's terms belong to that checkout. Four writers read `isLinkPending` and stand aside:
 *   1. SubscriptionMutationService.upgrade        -> coded 409 CHECKOUT_PAYMENT_PROCESSING, before any Stripe call
 *   2. PlatformAdminService.updatePlan            -> the same 409
 *   3. ScheduledPriceChangeService.apply          -> { applied: false, reason: "subscription_link_pending" }
 *   4. ScheduledPriceChangeService.restoreAfterScheduleCleared -> returns, Stripe untouched
 *
 * The in-memory specs stub the marker read. Here the LINKED marker is written by the REAL handler
 * (`harness.complete(session(1, "unpaid"))`, as link-pending.sa1332.db.spec.ts does) and read back by the REAL
 * `isLinkPending` on a real Prisma client; only Stripe is a stub. Every case asserts the precondition (the link is
 * pending) first, then that the writer stood aside: no Stripe write and the plan columns unchanged in Postgres.
 * Throwaway `qa-*` tenants (assertTestTenant), every row removed in afterAll.
 */
jest.mock("../common/db-locks", () => ({
  withAdvisoryLock: async (_opts: unknown, fn: () => Promise<unknown>) => ({
    acquired: true,
    value: await fn(),
  }),
  withAdvisoryLocks: async (_opts: unknown, fn: () => Promise<unknown>) => ({
    acquired: true,
    value: await fn(),
  }),
  _resetLockPoolForTests: async () => undefined,
  LockTimeoutError: class extends Error {},
  LockUnavailableError: class extends Error {},
}));

import { randomUUID } from "crypto";
import { ConflictException } from "@nestjs/common";
import { PrismaClient, TenantClass, TenantStatus } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { Pool } from "pg";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { PlatformAdminService } from "../platform-admin/platform-admin.service";
import { BillingEventService } from "./billing-event.service";
import {
  STRIPE_CHECKOUT_LINK_ENTITY,
  STRIPE_CHECKOUT_LINKED_ACTION,
} from "./config-snapshot-audit.constants";
import { isLinkPending } from "./link-pending";
import { MrrService } from "./mrr.service";
import { PlanCatalogService } from "./plan-catalog.service";
import { ProrationService } from "./proration.service";
import { ScheduledPriceChangeService } from "./scheduled-price-change";
import { SubscriptionMutationService } from "./subscription-mutation.service";
import { buildCheckoutHarness } from "../testing/checkout-completed-harness";
import { dropPublishedCatalog, ensurePublishedCatalog } from "../testing/ensure-published-catalog";
import { fakeStripeProducts } from "../testing/fake-stripe-products";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const SPEC = "link-pending-writers.w1523.db.spec.ts";
const DAY = 24 * 60 * 60 * 1000;
const secs = (ms: number) => Math.floor(ms / 1000);

describeDb(
  "W-1523: the base-item writers refuse a link-pending subscription (real Postgres)",
  () => {
    let pool: Pool;
    let prisma: PrismaClient;
    let catalog: PlanCatalogService;
    let createdCatalogId: string | undefined;
    let upgrader: SubscriptionMutationService;
    let platformAdmin: PlatformAdminService;
    let scheduledPrice: ScheduledPriceChangeService;
    const run = randomUUID().slice(0, 8);
    const tenantIds: string[] = [];
    let seq = 0;
    /** What the Stripe stub answers `getSubscription` with, by subscription id (set per tenant). */
    const stripeSubs = new Map<string, any>();
    const products = fakeStripeProducts();
    const stripe: any = {
      isConfigured: true,
      // The products table is only reachable if a writer got PAST its guard and meant to push a price.
      client: { products: products.products },
      getSubscription: jest.fn(async (id: string) => stripeSubs.get(id)),
      updateSubscription: jest.fn(),
    };
    const planTransition: any = {
      isEnabled: () => Promise.resolve(false),
      prepare: () => Promise.resolve({ enabled: false, planAllows: null }),
      onPlanChange: () => Promise.resolve({ action: "none" }),
      transactionOptions: () => undefined,
      invalidateCaches: () => undefined,
    };

    beforeAll(async () => {
      pool = new Pool({ connectionString: requireLocalDatabaseUrl() });
      prisma = new PrismaClient({ adapter: new PrismaPg(pool) } as any);
      // CI's fresh database has no published catalog (SA-398); a seeded one is reused untouched.
      createdCatalogId = await ensurePublishedCatalog(
        prisma,
        {
          plans: [
            { planKey: "STARTER", name: "Starter", monthlyPrice: 99 },
            { planKey: "GROWTH", name: "Growth", monthlyPrice: 249 },
          ],
          addons: [],
        },
        SPEC,
      );
      catalog = new PlanCatalogService(prisma as any);
      const events = new BillingEventService(prisma as any);
      const noop: any = { invalidate: jest.fn() };
      // The same constructor shape the checkout harness builds (checkout-completed-harness.ts), with the REAL catalog:
      // the harness's own `mutations` carries the stand-in catalog the unpaid completion needs, not the upgrade's.
      upgrader = new SubscriptionMutationService(
        prisma as any,
        catalog,
        new ProrationService(prisma as any, catalog),
        { getSubscription: jest.fn().mockResolvedValue(undefined) } as any,
        noop,
        events,
        noop,
        stripe,
        { notifyUpgradeConfirmed: jest.fn() } as any,
        planTransition,
      );
      // The shape upgrade-override-guard-2470.db.spec.ts uses for the real updatePlan (it never calls the billing service).
      const stub = {} as any;
      platformAdmin = new PlatformAdminService(
        prisma as any,
        stub, // jwtService
        stub, // config
        stub, // emailService
        stub, // billingService
        stub, // platformPricingService
        catalog,
        new ProrationService(prisma as any, catalog),
        noop, // entitlementsService
        events,
        stub, // meterService
        noop, // tenantStatusGuard
        { log: jest.fn().mockResolvedValue(undefined) } as any, // auditService
        new MrrService(prisma as any),
        stub, // tenantMirror
        stub, // featureOverrides
        planTransition,
        stripe,
      );
      scheduledPrice = new ScheduledPriceChangeService(prisma as any, stripe, catalog);
    });

    afterAll(async () => {
      if (tenantIds.length) {
        await prisma.auditLog.deleteMany({ where: { tenantId: { in: tenantIds } } });
        await prisma.billingEvent.deleteMany({ where: { tenantId: { in: tenantIds } } });
        await prisma.billingNotificationLog.deleteMany({ where: { tenantId: { in: tenantIds } } });
        await prisma.tenantAddon.deleteMany({ where: { tenantId: { in: tenantIds } } });
        await prisma.tenantSubscription.deleteMany({ where: { tenantId: { in: tenantIds } } });
        await prisma.tenant.deleteMany({ where: { id: { in: tenantIds } } });
      }
      await dropPublishedCatalog(prisma, createdCatalogId);
      await prisma?.$disconnect();
      await pool?.end();
    });

    beforeEach(() => {
      stripe.getSubscription.mockClear();
      stripe.updateSubscription.mockClear();
    });

    /** The published monthly price of a plan, in cents (read from the catalog the writers read, never assumed). */
    async function centsOf(planKey: string): Promise<number> {
      const def = (await catalog.getPublishedCatalog()).definitions.find(
        (d) => d.planKey === planKey,
      );
      if (!def) throw new Error(`${SPEC}: the published catalog has no ${planKey}`);
      return Math.round(Number(def.monthlyPrice) * 100);
    }

    /** A live monthly Stripe subscription whose single base item bills `cents` and renews at `periodEndMs`. */
    function liveStripeSub(subId: string, customer: string, cents: number, periodEndMs: number) {
      return {
        id: subId,
        status: "active",
        customer,
        metadata: {},
        items: {
          data: [
            {
              id: `si_live_${subId}`,
              quantity: 1,
              current_period_start: secs(periodEndMs - 30 * DAY),
              current_period_end: secs(periodEndMs),
              price: {
                id: `price_live_${subId}`,
                unit_amount: cents,
                currency: "usd",
                recurring: { interval: "month", interval_count: 1 },
                product: "rf_plan_live",
              },
            },
          ],
        },
      };
    }

    /**
     * A TRIAL tenant with a Stripe customer on file and no subscription yet (the checkout's customer check needs it),
     * exactly as link-pending.sa1332.db.spec.ts builds it.
     */
    async function trialTenant(label: string) {
      seq += 1;
      const slug = assertTestTenant(`qa-w1523-${run}-${seq}-${label}`, SPEC);
      const tenant = await prisma.tenant.create({
        data: { slug, name: slug, class: TenantClass.PRODUCTION, status: TenantStatus.TRIAL },
      });
      tenantIds.push(tenant.id);
      const customer = `cus_w1523_${run}_${seq}`;
      const subId = `sub_w1523_${run}_${seq}`;
      await prisma.tenantSubscription.create({
        data: {
          tenantId: tenant.id,
          planKey: "GROWTH",
          basePriceSnapshot: 249,
          discount: 0,
          cycle: "MONTHLY",
          periodStart: new Date(Date.now() - 2 * DAY),
          periodEnd: new Date(Date.now() + 12 * DAY),
          externalPayment: false,
          stripeCustomerId: customer,
        },
      });
      stripeSubs.set(subId, {
        id: subId,
        status: "incomplete",
        customer,
        metadata: {},
        items: {
          data: [
            {
              id: `si_base_${run}_${seq}`,
              quantity: 1,
              current_period_start: secs(Date.now() - 2 * DAY),
              current_period_end: secs(Date.now() + 28 * DAY),
              price: { unit_amount: 24900, product: { name: "Growth" } },
            },
          ],
        },
      });
      const harness = buildCheckoutHarness({
        prisma,
        catalog: {},
        stripe,
        events: new BillingEventService(prisma as any),
      });
      const session = (n: number, payment_status: "unpaid" | "paid") => ({
        id: `cs_w1523_${run}_${seq}_${n}`,
        customer,
        subscription: subId,
        payment_status,
        created: Math.floor(Date.now() / 1000),
        metadata: { tenantId: tenant.id }, // no planKey: the plain link, no plan-move machinery
      });
      return { tenantId: tenant.id, customer, subId, harness, session };
    }

    /**
     * Drives the REAL unpaid completion (no fabricated audit row), then asserts the precondition every case rests on:
     * one LINKED marker for the subscription and `isLinkPending` true.
     */
    async function linkedByUnpaidCompletion(label: string) {
      const t = await trialTenant(label);
      await t.harness.complete(t.session(1, "unpaid"));
      expect(
        await prisma.auditLog.count({
          where: {
            tenantId: t.tenantId,
            entityType: STRIPE_CHECKOUT_LINK_ENTITY,
            entityId: t.subId,
            action: STRIPE_CHECKOUT_LINKED_ACTION,
          },
        }),
      ).toBe(1);
      expect(await isLinkPending(prisma as any, t.tenantId, t.subId)).toBe(true);
      return t;
    }

    /** The plan columns a writer would move, read back from Postgres. */
    async function planColumns(tenantId: string) {
      const sub = await prisma.tenantSubscription.findUniqueOrThrow({
        where: { tenantId },
        select: {
          planKey: true,
          planVersionId: true,
          basePriceSnapshot: true,
          cycle: true,
          stripeSubId: true,
          downgradeToPlanKey: true,
          downgradeEffectiveAt: true,
          // restoreAfterScheduleCleared swallows a failure into this flag: unchanged proves it returned at the guard.
          needsReconcile: true,
          periodStart: true,
          periodEnd: true,
        },
      });
      const tenant = await prisma.tenant.findUniqueOrThrow({
        where: { id: tenantId },
        select: { plan: true, planVersionId: true, status: true },
      });
      return { sub: { ...sub, basePriceSnapshot: Number(sub.basePriceSnapshot) }, tenant };
    }

    const stripeUntouched = () => {
      expect(stripe.getSubscription).not.toHaveBeenCalled();
      expect(stripe.updateSubscription).not.toHaveBeenCalled();
      expect(products.products.create).not.toHaveBeenCalled();
    };

    it("W1 upgrade() on a link-pending ACTIVE business is refused 409 CHECKOUT_PAYMENT_PROCESSING; no Stripe call, plan columns unchanged", async () => {
      const t = await linkedByUnpaidCompletion("upgrade");
      // Reaches the guard: an ACTIVE business on STARTER asking for GROWTH is a genuine upgrade with a subscription row,
      // a plan key and no overdue invoice, so nothing refuses it before the link-pending check (card-first is off).
      await prisma.tenant.update({
        where: { id: t.tenantId },
        data: { status: TenantStatus.ACTIVE },
      });
      await prisma.tenantSubscription.update({
        where: { tenantId: t.tenantId },
        data: { planKey: "STARTER", basePriceSnapshot: 99 },
      });
      expect(await isLinkPending(prisma as any, t.tenantId, t.subId)).toBe(true);
      const before = await planColumns(t.tenantId);
      stripe.getSubscription.mockClear();
      stripe.updateSubscription.mockClear();

      const err: any = await upgrader.upgrade(t.tenantId, "GROWTH", "actor-w1523").then(
        () => null,
        (e: unknown) => e,
      );

      expect(err).toBeInstanceOf(ConflictException);
      expect((err as ConflictException).getResponse()).toMatchObject({
        code: API_ERROR_CODES.CHECKOUT_PAYMENT_PROCESSING,
      });
      stripeUntouched();
      expect(await planColumns(t.tenantId)).toEqual(before);
      expect(
        await prisma.billingEvent.count({ where: { tenantId: t.tenantId, type: "plan.changed" } }),
      ).toBe(0);
    }, 90_000);

    it("W2 updatePlan() (staff) on a link-pending ACTIVE business is refused 409 CHECKOUT_PAYMENT_PROCESSING; no Stripe call, plan columns unchanged", async () => {
      const t = await linkedByUnpaidCompletion("adminplan");
      // Reaches the guard: the business exists, no overdue invoice, no cancellation armed (the refusal just above the
      // guard), and GROWTH is in the published catalog (resolvePublishedPlan runs first).
      await prisma.tenant.update({
        where: { id: t.tenantId },
        data: { status: TenantStatus.ACTIVE },
      });
      await prisma.tenantSubscription.update({
        where: { tenantId: t.tenantId },
        data: { planKey: "STARTER", basePriceSnapshot: 99 },
      });
      expect(await isLinkPending(prisma as any, t.tenantId, t.subId)).toBe(true);
      const before = await planColumns(t.tenantId);
      stripe.getSubscription.mockClear();
      stripe.updateSubscription.mockClear();

      const err: any = await platformAdmin
        .updatePlan(t.tenantId, { plan: "GROWTH" } as any, null)
        .then(
          () => null,
          (e: unknown) => e,
        );

      expect(err).toBeInstanceOf(ConflictException);
      expect((err as ConflictException).getResponse()).toMatchObject({
        code: API_ERROR_CODES.CHECKOUT_PAYMENT_PROCESSING,
      });
      stripeUntouched();
      expect(await planColumns(t.tenantId)).toEqual(before);
      expect(
        await prisma.billingEvent.count({ where: { tenantId: t.tenantId, type: "plan.changed" } }),
      ).toBe(0);
    }, 90_000);

    it("W3 the scheduled price push on a link-pending subscription returns subscription_link_pending and never reads or writes Stripe", async () => {
      const t = await linkedByUnpaidCompletion("push");
      // Reaches the guard: an ACTIVE business with a Stripe subscription and a downgrade to STARTER due in 24 h (inside
      // the 48 h window, not yet ended), Stripe configured. Every early return of applyLocked is behind it, and Stripe
      // below bills GROWTH, so without the guard the push would send STARTER's price.
      const effectiveAt = new Date(Date.now() + DAY);
      await prisma.tenant.update({
        where: { id: t.tenantId },
        data: { status: TenantStatus.ACTIVE },
      });
      await prisma.tenantSubscription.update({
        where: { tenantId: t.tenantId },
        data: { downgradeToPlanKey: "STARTER", downgradeEffectiveAt: effectiveAt },
      });
      stripeSubs.set(
        t.subId,
        liveStripeSub(t.subId, t.customer, await centsOf("GROWTH"), effectiveAt.getTime()),
      );
      expect(await isLinkPending(prisma as any, t.tenantId, t.subId)).toBe(true);
      const before = await planColumns(t.tenantId);
      stripe.getSubscription.mockClear();
      stripe.updateSubscription.mockClear();

      const out = await scheduledPrice.apply(t.tenantId, new Date());

      expect(out).toEqual({ applied: false, reason: "subscription_link_pending" });
      stripeUntouched();
      expect(await planColumns(t.tenantId)).toEqual(before);
    }, 90_000);

    it("W4 restoreAfterScheduleCleared on a link-pending subscription leaves Stripe untouched", async () => {
      const t = await linkedByUnpaidCompletion("restore");
      // Reaches the guard: a Stripe subscription, a plan key, Stripe configured and the schedule cleared (the row carries
      // no downgrade), which is what `mustBeCleared` needs. Stripe below still bills STARTER's price (the cleared target
      // an earlier push left), so without the guard the restore would put GROWTH's price back.
      await prisma.tenant.update({
        where: { id: t.tenantId },
        data: { status: TenantStatus.ACTIVE },
      });
      await prisma.tenantSubscription.update({
        where: { tenantId: t.tenantId },
        data: { downgradeToPlanKey: null, downgradeEffectiveAt: null },
      });
      stripeSubs.set(
        t.subId,
        liveStripeSub(t.subId, t.customer, await centsOf("STARTER"), Date.now() + DAY),
      );
      expect(await isLinkPending(prisma as any, t.tenantId, t.subId)).toBe(true);
      const before = await planColumns(t.tenantId);
      stripe.getSubscription.mockClear();
      stripe.updateSubscription.mockClear();

      await expect(
        scheduledPrice.restoreAfterScheduleCleared(t.tenantId, "STARTER"),
      ).resolves.toBeUndefined();

      stripeUntouched();
      expect(await planColumns(t.tenantId)).toEqual(before);
    }, 90_000);
  },
);
