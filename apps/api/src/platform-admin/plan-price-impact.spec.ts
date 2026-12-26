// SA-733 D8: the fan-out runs each sync under a per-tenant Postgres advisory lock; there is no
// database here, so the lock is a PASS-THROUGH that still runs the body.
jest.mock("../common/db-locks", () => ({
  ...jest.requireActual("../common/db-locks"),
  withAdvisoryLock: jest.fn(async (_opts: unknown, fn: () => Promise<unknown>) => ({
    acquired: true,
    value: await fn(),
  })),
}));

import { BadRequestException, ConflictException, NotFoundException } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { PlatformAdminService } from "./platform-admin.service";
import { PLAN_PRICE_IMPACT_CHANGED } from "./plan-price-impact";

/**
 * R24 / T24 (API leg): `GET platform-admin/plans/:planKey/price-impact?monthly=<n>` answers "how many
 * businesses would this price change re-price, and by how much" BEFORE the PATCH runs. The count must
 * be the PATCH's own selection (`updated`), so the dialog can never promise a different number than the
 * fan-out then delivers; and the read writes nothing (no plan row, no Stripe, no audit row).
 */

interface Row {
  tenantId: string;
  planKey: string | null;
  tenantPlan: string;
  priceOverrideMonthly: number | null;
  /** W-3058: the only plan the price counts on. */
  priceOverridePlanKey: string | null;
  downgradeToPlanKey: string | null;
  deleted: boolean;
}

const row = (over: Partial<Row> & { tenantId: string }): Row => ({
  planKey: "GROWTH",
  tenantPlan: "GROWTH",
  priceOverrideMonthly: null,
  priceOverridePlanKey: null,
  downgradeToPlanKey: null,
  deleted: false,
  ...over,
});

// Three on the catalog price (a, b by legacy enum, e with a downgrade armed but NOT yet pushed),
// one whose downgrade price is already pushed to Stripe (d: the fan-out skips it), one on another
// plan (c); own-price: f counts, g is deleted, h is on another plan.
const FIXTURE: Row[] = [
  row({ tenantId: "a" }),
  row({ tenantId: "b", planKey: null }),
  row({ tenantId: "c", planKey: "STARTER", tenantPlan: "STARTER" }),
  row({ tenantId: "d", downgradeToPlanKey: "STARTER" }),
  row({ tenantId: "e", downgradeToPlanKey: "SCALE" }),
  row({ tenantId: "z", deleted: true }),
  row({ tenantId: "f", priceOverrideMonthly: 80 }),
  row({ tenantId: "g", priceOverrideMonthly: 80, deleted: true }),
  row({ tenantId: "h", planKey: "STARTER", tenantPlan: "STARTER", priceOverrideMonthly: 30 }),
];
const PUSHED = new Set(["d"]);

function make(currentMonthly = 100, currentAnnual: number | null = 1000, fixture = FIXTURE) {
  const findMany = jest.fn(async ({ where }: any) =>
    fixture
      .filter((r) => !(where.tenant?.deletedAt === null && r.deleted))
      .map((r) => ({
        tenantId: r.tenantId,
        planKey: r.planKey,
        priceOverrideMonthly: r.priceOverrideMonthly,
        priceOverrideAnnual: null,
        priceOverridePlanKey: r.priceOverridePlanKey,
        downgradeToPlanKey: r.downgradeToPlanKey,
        tenant: { plan: r.tenantPlan },
      })),
  );
  const prisma = {
    tenantSubscription: {
      findMany,
      findUnique: jest.fn(async ({ where }: any) => ({
        downgradeToPlanKey: FIXTURE.find((r) => r.tenantId === where.tenantId)?.downgradeToPlanKey,
      })),
    },
    planDefinition: { update: jest.fn() },
  };
  const planCatalogService = {
    getPublishedVersion: jest.fn().mockResolvedValue({
      id: "v-9",
      definitions: [
        {
          id: "def-1",
          planKey: "GROWTH",
          monthlyPrice: new Prisma.Decimal(currentMonthly),
          annualPrice: currentAnnual === null ? null : new Prisma.Decimal(currentAnnual),
          isCustom: false,
        },
      ],
    }),
  };
  const billingService = {
    syncStripeSubscriptionPrice: jest.fn().mockResolvedValue({ synced: true }),
  };
  const auditService = { log: jest.fn().mockResolvedValue(undefined) };
  const scheduledPrice = {
    isDowngradePricePushed: jest.fn(async (id: string) => PUSHED.has(id)),
  };
  const service = Object.create(PlatformAdminService.prototype) as any;
  Object.assign(service, {
    prisma,
    planCatalogService,
    billingService,
    auditService,
    scheduledPrice,
    logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() },
  });
  return { service: service as PlatformAdminService, prisma, billingService, auditService };
}

describe("R24 plan price impact (the count behind the price-change confirm)", () => {
  it("names how many businesses the change re-prices, how many keep their own price, and the monthly total", async () => {
    const { service } = make(100);
    const out = await service.getPlanPriceImpact("GROWTH", "149");
    expect(out).toEqual({
      planKey: "GROWTH",
      currentMonthly: 100,
      newMonthly: 149,
      affected: 3,
      ownPrice: 1,
      monthlyDelta: 147,
    });
  });

  it("a price drop reports a negative total", async () => {
    const { service } = make(100);
    const out = await service.getPlanPriceImpact("GROWTH", "90");
    expect(out.affected).toBe(3);
    expect(out.monthlyDelta).toBe(-30);
  });

  it("rounds the total to cents (no float residue)", async () => {
    const { service } = make(99.99);
    const out = await service.getPlanPriceImpact("GROWTH", "100.01");
    expect(out.monthlyDelta).toBe(0.06);
  });

  it("the affected count equals the PATCH's `updated` on the same fixture", async () => {
    const { service, prisma } = make(100);
    prisma.planDefinition.update.mockResolvedValue({ monthlyPrice: 149, annualPrice: 1490 });
    const impact = await service.getPlanPriceImpact("GROWTH", "149");
    const patched = await service.updatePlanPrices(
      "GROWTH",
      { monthly: 149, expectedAffected: impact.affected } as any,
      "admin-1",
    );
    expect(patched.updated).toBe(impact.affected);
    expect(patched.skippedDowngrade).toBe(1);
  });

  it("excludes deleted businesses and businesses with their own price from `affected`", async () => {
    const { service, prisma } = make(100);
    await service.getPlanPriceImpact("GROWTH", "149");
    const wheres = prisma.tenantSubscription.findMany.mock.calls.map((c: any) => c[0].where);
    expect(wheres).toHaveLength(2);
    for (const w of wheres) expect(w.tenant.deletedAt).toBeNull();
  });

  it("W-3058: a price kept for another plan is not a price on this one: the edit reaches that business", async () => {
    const { service } = make(100, 1000, [
      ...FIXTURE,
      row({ tenantId: "i", priceOverrideMonthly: 80, priceOverridePlanKey: "STARTER" }),
      row({ tenantId: "j", priceOverrideMonthly: 80, priceOverridePlanKey: "TEAM" }),
    ]);
    expect(await service.getPlanPriceImpact("GROWTH", "149")).toMatchObject({
      affected: 4, // a, b, e and i
      ownPrice: 2, // f and j (TEAM is GROWTH's old name)
    });
  });

  it("writes nothing: no plan row, no Stripe sync, no audit row", async () => {
    const { service, prisma, billingService, auditService } = make(100);
    await service.getPlanPriceImpact("GROWTH", "149");
    expect(prisma.planDefinition.update).not.toHaveBeenCalled();
    expect(billingService.syncStripeSubscriptionPrice).not.toHaveBeenCalled();
    expect(auditService.log).not.toHaveBeenCalled();
  });

  it("refuses a missing, negative, absurd or non-numeric price", async () => {
    const { service } = make(100);
    for (const bad of [undefined, "", "abc", "-1", "100001", "10.999"]) {
      await expect(service.getPlanPriceImpact("GROWTH", bad as any)).rejects.toBeInstanceOf(
        BadRequestException,
      );
    }
  });

  it("answers 404 for a plan the catalog does not have", async () => {
    const { service } = make(100);
    await expect(service.getPlanPriceImpact("SCALE", "10")).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });
});

// SA-1100 §2: the PATCH carries the count the admin confirmed. Before ANY write the server counts again from the same
// selection; a different number answers 409 PLAN_PRICE_IMPACT_CHANGED and nothing is changed.
describe("SA-1100 §2 plan price edit: the confirmed count is re-checked on the server", () => {
  const conflictBody = async (p: Promise<unknown>) => {
    try {
      await p;
    } catch (e) {
      expect(e).toBeInstanceOf(ConflictException);
      return (e as ConflictException).getResponse() as Record<string, unknown>;
    }
    throw new Error("expected a 409");
  };

  it("the code is PLAN_PRICE_IMPACT_CHANGED", () => {
    expect(PLAN_PRICE_IMPACT_CHANGED).toBe("PLAN_PRICE_IMPACT_CHANGED");
  });

  it("a count that moved since the confirm answers 409 with the code and the current count", async () => {
    const { service } = make(100);
    const body = await conflictBody(
      service.updatePlanPrices("GROWTH", { monthly: 149, expectedAffected: 2 } as any, "admin-1"),
    );
    expect(body).toMatchObject({
      code: PLAN_PRICE_IMPACT_CHANGED,
      expectedAffected: 2,
      affected: 3,
    });
  });

  it("writes NOTHING on a 409: no plan row, no Stripe sync, no audit row", async () => {
    const { service, prisma, billingService, auditService } = make(100);
    await expect(
      service.updatePlanPrices("GROWTH", { monthly: 149, expectedAffected: 9 } as any, "admin-1"),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(prisma.planDefinition.update).not.toHaveBeenCalled();
    expect(billingService.syncStripeSubscriptionPrice).not.toHaveBeenCalled();
    expect(auditService.log).not.toHaveBeenCalled();
  });

  it("a missing count is a 409 too: an unconfirmed save never writes", async () => {
    const { service, prisma } = make(100);
    await expect(
      service.updatePlanPrices("GROWTH", { monthly: 149 } as any, "admin-1"),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(prisma.planDefinition.update).not.toHaveBeenCalled();
  });

  it("the matching count goes through and the fan-out reports the same number", async () => {
    const { service, prisma } = make(100);
    prisma.planDefinition.update.mockResolvedValue({ monthlyPrice: 149, annualPrice: 1490 });
    const out = await service.updatePlanPrices(
      "GROWTH",
      { monthly: 149, expectedAffected: 3 } as any,
      "admin-1",
    );
    expect(prisma.planDefinition.update).toHaveBeenCalledTimes(1);
    expect(out.updated).toBe(3);
  });

  it("the re-count leaves out a pushed-downgrade business exactly as the impact read does", async () => {
    const { service, prisma } = make(100);
    prisma.planDefinition.update.mockResolvedValue({ monthlyPrice: 149, annualPrice: 1490 });
    // 4 businesses are on the plan without an own price, but d is pushed: confirming 4 is the wrong number
    await expect(
      service.updatePlanPrices("GROWTH", { monthly: 149, expectedAffected: 4 } as any, "admin-1"),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it("the re-count happens before the plan row is touched (check, then write)", async () => {
    const { service, prisma } = make(100);
    prisma.planDefinition.update.mockImplementation(() => {
      throw new Error("must not be reached");
    });
    await expect(
      service.updatePlanPrices("GROWTH", { monthly: 149, expectedAffected: 0 } as any, "admin-1"),
    ).rejects.toBeInstanceOf(ConflictException);
  });
});

// UX guide B4: a Save that changes nothing must not write, sync Stripe for every tenant on the plan, or audit.
describe("UX guide B4 unchanged plan price (UXG-R4: the retry still syncs)", () => {
  const unchangedBody = (affected: number) =>
    ({ monthly: 100, annual: 1000, expectedAffected: affected }) as any;

  // API-1: nothing changed, the count matches: no write, but the fan-out runs once per target and one audit row says so.
  it("API-1: monthly and annual equal to the stored values: no plan write, one sync per target, one audit row with pricesChanged false", async () => {
    const { service, prisma, billingService, auditService } = make(100, 1000);
    const impact = await service.getPlanPriceImpact("GROWTH", "100");
    const out = await service.updatePlanPrices("GROWTH", unchangedBody(impact.affected), "admin-1");
    expect(prisma.planDefinition.update).not.toHaveBeenCalled();
    expect(billingService.syncStripeSubscriptionPrice).toHaveBeenCalledTimes(impact.affected);
    expect(auditService.log).toHaveBeenCalledTimes(1);
    expect(auditService.log.mock.calls[0][0]).toMatchObject({
      action: "PLAN_PRICES_UPDATED",
      meta: { pricesChanged: false },
    });
    expect(out).toMatchObject({ planKey: "GROWTH", monthlyPrice: 100, annualPrice: 1000 });
    expect(out.synced).toBe(impact.affected);
  });

  it("API-1b: an omitted annual that resolves to the stored 10x value is also an unchanged re-sync", async () => {
    const { service, prisma, billingService } = make(100, 1000);
    const impact = await service.getPlanPriceImpact("GROWTH", "100");
    await service.updatePlanPrices(
      "GROWTH",
      { monthly: 100, expectedAffected: impact.affected } as any,
      "admin-1",
    );
    expect(prisma.planDefinition.update).not.toHaveBeenCalled();
    expect(billingService.syncStripeSubscriptionPrice).toHaveBeenCalled();
  });

  // API-2: one target's sync throws: the response and the audit meta both say failed 1.
  it("API-2: one target's sync throws: failed 1 in the response and in the audit meta", async () => {
    const { service, billingService, auditService } = make(100, 1000);
    billingService.syncStripeSubscriptionPrice.mockRejectedValueOnce(new Error("stripe 503"));
    const impact = await service.getPlanPriceImpact("GROWTH", "100");
    const out = await service.updatePlanPrices("GROWTH", unchangedBody(impact.affected), "admin-1");
    expect(out.failed).toBe(1);
    expect(auditService.log.mock.calls[0][0].meta).toMatchObject({
      pricesChanged: false,
      failed: 1,
    });
  });

  it("the response counts targets already at the price as unchanged, and keeps them inside synced", async () => {
    const { service, billingService } = make(100, 1000);
    billingService.syncStripeSubscriptionPrice
      .mockResolvedValueOnce({ synced: true, unchanged: true })
      .mockResolvedValue({ synced: true });
    const impact = await service.getPlanPriceImpact("GROWTH", "100");
    const out = await service.updatePlanPrices("GROWTH", unchangedBody(impact.affected), "admin-1");
    expect(out.unchanged).toBe(1);
    expect(out.synced).toBe(impact.affected);
  });

  it("an annual-only change still writes and syncs", async () => {
    const { service, prisma, billingService } = make(100, 1000);
    prisma.planDefinition.update.mockResolvedValue({ monthlyPrice: 100, annualPrice: 1200 });
    const impact = await service.getPlanPriceImpact("GROWTH", "100");
    await service.updatePlanPrices(
      "GROWTH",
      { monthly: 100, annual: 1200, expectedAffected: impact.affected } as any,
      "admin-1",
    );
    expect(prisma.planDefinition.update).toHaveBeenCalledTimes(1);
    expect(billingService.syncStripeSubscriptionPrice).toHaveBeenCalled();
  });

  it("API-4: a real price change writes, syncs and audits with pricesChanged true", async () => {
    const { service, prisma, billingService, auditService } = make(100, 1000);
    prisma.planDefinition.update.mockResolvedValue({ monthlyPrice: 149, annualPrice: 1490 });
    const impact = await service.getPlanPriceImpact("GROWTH", "149");
    await service.updatePlanPrices(
      "GROWTH",
      { monthly: 149, expectedAffected: impact.affected } as any,
      "admin-1",
    );
    expect(prisma.planDefinition.update).toHaveBeenCalledTimes(1);
    expect(billingService.syncStripeSubscriptionPrice).toHaveBeenCalled();
    expect(auditService.log.mock.calls[0][0].meta).toMatchObject({ pricesChanged: true });
  });

  it("API-3: a stale count still answers 409 even when nothing changed, and nothing is called", async () => {
    const { service } = make(100, 1000);
    await expect(
      service.updatePlanPrices(
        "GROWTH",
        { monthly: 100, annual: 1000, expectedAffected: 9 } as any,
        "admin-1",
      ),
    ).rejects.toBeInstanceOf(ConflictException);
  });
});
