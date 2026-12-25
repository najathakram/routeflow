/**
 * W-3027, real Postgres and the REAL tenant-price advisory lock: the back office alters a scheduled change while the
 * sweep is putting the first target's price on the card. The alter waits, sees that price, puts the kept plan's price
 * back and only then re-points the row, so keeping the plan afterwards leaves the card on the kept plan's price.
 * Stripe is a stateful fake. Throwaway `qa-*` tenant (assertTestTenant), removed in afterAll.
 */
import { randomUUID } from "crypto";
import { PrismaClient, TenantClass, TenantStatus } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { Pool } from "pg";
import { toCents } from "@routeflow/pricing";
import { _resetLockPoolForTests } from "../common/db-locks";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { PlatformAdminService } from "../platform-admin/platform-admin.service";
import { dropPublishedCatalog, ensurePublishedCatalog } from "../testing/ensure-published-catalog";
import { fakeStripeSubscription } from "../testing/fake-stripe-subscription";
import { BillingEventService } from "./billing-event.service";
import { MrrService } from "./mrr.service";
import { PlanCatalogService } from "./plan-catalog.service";
import { ProrationService } from "./proration.service";
import { ScheduledPriceChangeService } from "./scheduled-price-change";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const SPEC = "scheduled-price-reschedule.w3027.db.spec.ts";
const DAY = 24 * 60 * 60 * 1000;

describeDb("W-3027: a scheduled change altered while its price is being pushed", () => {
  let pool: Pool;
  let prisma: PrismaClient;
  let catalog: PlanCatalogService;
  let createdCatalogId: string | undefined;
  let tenantId: string | undefined;

  beforeAll(async () => {
    pool = new Pool({ connectionString: requireLocalDatabaseUrl() });
    prisma = new PrismaClient({ adapter: new PrismaPg(pool) });
    createdCatalogId = await ensurePublishedCatalog(
      prisma,
      {
        plans: [
          { planKey: "STARTER", name: "Starter", monthlyPrice: 99 },
          { planKey: "GROWTH", name: "Growth", monthlyPrice: 249 },
          { planKey: "SCALE", name: "Scale", monthlyPrice: 499 },
        ],
        addons: [],
      },
      SPEC,
    );
    catalog = new PlanCatalogService(prisma as any);
  });

  afterAll(async () => {
    if (tenantId) {
      await prisma.billingEvent.deleteMany({ where: { tenantId } });
      await prisma.auditLog.deleteMany({ where: { tenantId } });
      await prisma.tenantSubscription.deleteMany({ where: { tenantId } });
      await prisma.tenant.deleteMany({ where: { id: tenantId } });
    }
    await dropPublishedCatalog(prisma, createdCatalogId);
    await _resetLockPoolForTests();
    await prisma.$disconnect();
    await pool.end();
  });

  it("push, alter, keep: the card ends on the kept plan's price [the first target's]", async () => {
    const defs = (await catalog.getPublishedCatalog()).definitions;
    const cents = (key: string) =>
      toCents(Number(defs.find((d) => d.planKey === key)?.monthlyPrice));
    const run = randomUUID().slice(0, 8);
    const slug = assertTestTenant(`qa-w3027-${run}`, SPEC);
    const renewal = new Date(Math.floor((Date.now() + DAY) / 1000) * 1000);
    const tenant = await prisma.tenant.create({
      data: {
        slug,
        name: slug,
        class: TenantClass.PRODUCTION,
        status: TenantStatus.ACTIVE,
        plan: "PROFESSIONAL",
      },
    });
    tenantId = tenant.id;
    await prisma.tenantSubscription.create({
      data: {
        tenantId: tenant.id,
        planKey: "SCALE",
        basePriceSnapshot: 499,
        discount: 0,
        cycle: "MONTHLY",
        periodStart: new Date(renewal.getTime() - 30 * DAY),
        periodEnd: renewal,
        stripeSubId: `sub_w3027_${run}`,
        downgradeToPlanKey: "GROWTH",
        downgradeEffectiveAt: renewal,
      },
    });
    const stripe: any = fakeStripeSubscription([
      {
        id: "si_base",
        quantity: 1,
        current_period_start: Math.floor(renewal.getTime() / 1000) - 30 * 86400,
        current_period_end: renewal.getTime() / 1000,
        price: {
          unit_amount: cents("SCALE"),
          currency: "usd",
          recurring: { interval: "month" },
          product: "rf_plan_scale",
        },
      },
    ]);
    const scheduled = new ScheduledPriceChangeService(prisma as any, stripe, catalog);
    const none: any = { invalidate: jest.fn() };
    const admin = new PlatformAdminService(
      prisma as any,
      none, // jwtService
      none, // config
      none, // emailService
      none, // billingService
      none, // platformPricingService
      catalog,
      new ProrationService(prisma as any, catalog),
      none, // entitlementsService
      new BillingEventService(prisma as any),
      none, // meterService
      none, // tenantStatusGuard
      { log: jest.fn().mockResolvedValue(undefined) } as any, // auditService
      new MrrService(prisma as any),
      none, // tenantMirror
      none, // featureOverrides
      {
        prepare: () => Promise.resolve({ enabled: false, planAllows: null }),
        onPlanChange: () => Promise.resolve({ action: "none" }),
        transactionOptions: () => undefined,
        invalidateCaches: () => undefined,
      } as any,
      stripe,
      scheduled,
    );

    // The sweep holds the lock, stopped at its Stripe read; the alter starts meanwhile.
    const read = stripe.getSubscription.getMockImplementation();
    let atStripe!: () => void;
    const reached = new Promise<void>((r) => (atStripe = r));
    let go!: () => void;
    const gate = new Promise<void>((r) => (go = r));
    stripe.getSubscription.mockImplementationOnce(async (...a: unknown[]) => {
      atStripe();
      await gate;
      return read(...a);
    });
    const push = scheduled.applyDue();
    await reached;
    let altered = false;
    const alter = admin
      .updatePlan(tenant.id, { plan: "STARTER" } as any, null)
      .then(() => (altered = true));
    await new Promise((r) => setTimeout(r, 500));
    expect(altered).toBe(false); // waiting on the lock
    go();
    expect((await push).pushed).toBe(1);
    await alter;

    const row = () =>
      prisma.tenantSubscription.findUniqueOrThrow({ where: { tenantId: tenant.id } });
    expect((await row()).downgradeToPlanKey).toBe("STARTER");
    expect(stripe.amountOf("si_base")).toBe(cents("SCALE"));

    // The business keeps its plan (what resume() does: clear, then restore).
    await prisma.tenantSubscription.update({
      where: { tenantId: tenant.id },
      data: { downgradeToPlanKey: null, downgradeEffectiveAt: null },
    });
    await scheduled.restoreAfterScheduleCleared(tenant.id, "STARTER");
    expect(stripe.amountOf("si_base")).toBe(cents("SCALE"));
    expect((await row()).needsReconcile).toBe(false);
  }, 60_000);
});
