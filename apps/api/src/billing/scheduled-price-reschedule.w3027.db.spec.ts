/**
 * W-3027, real Postgres and the REAL tenant-price advisory lock: the back office alters a scheduled change while the
 * sweep is putting the first target's price on the card. The alter waits, sees that price, puts the kept plan's price
 * back, re-points the row and pushes the new target at once, so keeping the plan afterwards still finds its own price.
 * In the last hour before the renewal no hourly check comes any more: each save there must leave the right price itself.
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
import { PlatformPricingService } from "./platform-pricing.service";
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
  const tenantIds: string[] = [];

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
    const where = { tenantId: { in: tenantIds } };
    await prisma.billingEvent.deleteMany({ where });
    await prisma.auditLog.deleteMany({ where });
    await prisma.tenantSubscription.deleteMany({ where });
    await prisma.tenant.deleteMany({ where: { id: { in: tenantIds } } });
    await dropPublishedCatalog(prisma, createdCatalogId);
    await _resetLockPoolForTests();
    await prisma.$disconnect();
    await pool.end();
  });

  /** A business on SCALE, renewing in `ms`, with an optional change to `armed` whose price may be on the card already. */
  async function business(ms: number, armed: string | null, onCard: string) {
    const defs = (await catalog.getPublishedCatalog()).definitions;
    const cents = (key: string) =>
      toCents(Number(defs.find((d) => d.planKey === key)?.monthlyPrice));
    const run = randomUUID().slice(0, 8);
    const slug = assertTestTenant(`qa-w3027-${run}`, SPEC);
    const renewal = new Date(Math.floor((Date.now() + ms) / 1000) * 1000);
    const tenant = await prisma.tenant.create({
      data: {
        slug,
        name: slug,
        class: TenantClass.PRODUCTION,
        status: TenantStatus.ACTIVE,
        plan: "PROFESSIONAL",
      },
    });
    tenantIds.push(tenant.id);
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
        downgradeToPlanKey: armed,
        downgradeEffectiveAt: armed && renewal,
      },
    });
    const stripe: any = fakeStripeSubscription([
      {
        id: "si_base",
        quantity: 1,
        current_period_start: Math.floor(renewal.getTime() / 1000) - 30 * 86400,
        current_period_end: renewal.getTime() / 1000,
        price: {
          unit_amount: cents(onCard),
          currency: "usd",
          recurring: { interval: "month" },
          product: "rf_plan_scale",
        },
      },
    ]);
    const scheduled = new ScheduledPriceChangeService(prisma as any, stripe, catalog);
    const none: any = { invalidate: jest.fn() };
    const events = new BillingEventService(prisma as any);
    const admin = new PlatformAdminService(
      prisma as any,
      none, // jwtService
      none, // config
      none, // emailService
      none, // billingService
      new PlatformPricingService(prisma as any, catalog, stripe),
      catalog,
      new ProrationService(prisma as any, catalog),
      none, // entitlementsService
      events,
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
    return {
      id: tenant.id,
      cents,
      stripe,
      scheduled,
      events,
      save: (plan: string) => admin.updatePlan(tenant.id, { plan } as any, null),
      card: () => stripe.amountOf("si_base"),
      row: () => prisma.tenantSubscription.findUniqueOrThrow({ where: { tenantId: tenant.id } }),
      /** Stripe has cut the renewal; the push is tried again before the nightly change. */
      afterRenewal: async () => {
        stripe.state.items[0].current_period_end += 30 * 86400;
        await scheduled.apply(tenant.id, new Date(renewal.getTime() + 60_000));
      },
    };
  }

  // On SCALE ($499), GROWTH ($249) on the card, the renewal in 30 minutes: no hourly check comes in between.
  const HALF_HOUR = 30 * 60 * 1000;
  it.each<[string, string | null, string[], string]>([
    ["altered to another plan and back [49900]", "GROWTH", ["STARTER", "GROWTH"], "GROWTH"],
    ["cleared, then made again [49900]", "GROWTH", ["PROFESSIONAL", "GROWTH"], "GROWTH"],
    ["altered once [49900]", "GROWTH", ["STARTER"], "STARTER"],
    ["first made [49900]", null, ["GROWTH"], "GROWTH"],
    ["cleared for good", "GROWTH", ["PROFESSIONAL"], "SCALE"],
  ])(
    "the last hour, %s: the right price at the renewal and after",
    async (_l, armed, saves, want) => {
      const b = await business(HALF_HOUR, armed, armed ?? "SCALE");
      for (const plan of saves) await b.save(plan);
      expect(b.card()).toBe(b.cents(want));
      await b.afterRenewal();
      expect(b.card()).toBe(b.cents(want));
    },
  );

  it.each(["STARTER", "PROFESSIONAL"])(
    "the last hour, the save itself fails after the undo (%s): the change still on the row keeps its price [49900]",
    async (plan) => {
      const b = await business(HALF_HOUR, "GROWTH", "GROWTH");
      jest.spyOn(b.events, "emit").mockRejectedValue(new Error("database down"));
      await expect(b.save(plan)).rejects.toThrow("database down");
      expect((await b.row()).downgradeToPlanKey).toBe("GROWTH");
      expect(b.card()).toBe(b.cents("GROWTH"));
    },
  );

  it("three days before the renewal a save pushes nothing: the announcement and the hourly check do", async () => {
    const b = await business(3 * DAY, null, "SCALE");
    await b.save("GROWTH");
    expect(b.stripe.updateSubscription).not.toHaveBeenCalled();
  });

  it("push, alter, keep: the card ends on the kept plan's price [the first target's]", async () => {
    const b = await business(DAY, null, "SCALE");
    const { stripe, scheduled, cents, row } = b;
    await prisma.tenantSubscription.update({
      where: { tenantId: b.id },
      data: { downgradeToPlanKey: "GROWTH", downgradeEffectiveAt: (await row()).periodEnd },
    });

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
    const push = scheduled.apply(b.id); // the hourly check's own call, for this business only
    await reached;
    let altered = false;
    const alter = b.save("STARTER").then(() => (altered = true));
    await new Promise((r) => setTimeout(r, 500));
    expect(altered).toBe(false); // waiting on the lock
    go();
    expect((await push).applied).toBe(true);
    await alter;

    expect((await row()).downgradeToPlanKey).toBe("STARTER");
    expect(
      stripe.updateSubscription.mock.calls.map((c: any[]) => c[1].items[0].price_data.unit_amount),
    ).toEqual([cents("GROWTH"), cents("SCALE"), cents("STARTER")]);

    // The business keeps its plan (what resume() does: clear, then restore).
    await prisma.tenantSubscription.update({
      where: { tenantId: b.id },
      data: { downgradeToPlanKey: null, downgradeEffectiveAt: null },
    });
    await scheduled.restoreAfterScheduleCleared(b.id, "STARTER");
    expect(stripe.amountOf("si_base")).toBe(cents("SCALE"));
    expect((await row()).needsReconcile).toBe(false);
  }, 60_000);
});
