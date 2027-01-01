/**
 * W-1504 PR-5c (R9 amended, R-655; T19), real Postgres, throwaway `qa-*` tenants, dummy data. Inventory "Set cost"
 * (`setCostBasisInTx` -> `applyStockMovements` `{set, standard: true}`) writes `standardCost` on a STANDARD product; it
 * must write the same `product.cost-changed` row the product edit writes (before/after at 4 dp, via STAFF, the
 * impersonator) in the write's own transaction. The same cost writes none. W-3902 changed the pin for every other
 * method on purpose: it used to write no row, so a replaced average could not be seen or put back; now it writes one
 * about `averageCost` (standardCost untouched). Every door: single Set cost, bulk Set cost, and a stock count's cost correction. DB lane.
 */
import { Test, TestingModule } from "@nestjs/testing";
import { randomUUID } from "crypto";
import { InventoryService } from "./inventory.service";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { StockAlertService } from "../stock-alerts/stock-alert.service";
import * as auditEvent from "../audit/audit-event";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);
let seq = 0;

describeDb("W-1504 R9 inventory Set cost writes product.cost-changed: real Postgres", () => {
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let inventory: InventoryService;
  const tenantIds: string[] = [];

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        InventoryService,
        { provide: PrismaService, useValue: prisma },
        {
          provide: StockAlertService,
          useValue: { fireForProducts: jest.fn().mockResolvedValue({ notified: 0 }) },
        },
      ],
    }).compile();
    inventory = module.get(InventoryService);
  }, 120_000);

  afterEach(() => jest.restoreAllMocks());

  afterAll(async () => {
    for (const tenantId of tenantIds) {
      // eslint-disable-next-line no-await-in-loop
      await (async () => {
        await prisma.auditLog.deleteMany({ where: { tenantId } });
        await prisma.stockCountLine.deleteMany({ where: { tenantId } });
        await prisma.stockCountSession.deleteMany({ where: { tenantId } });
        await prisma.stockLot.deleteMany({ where: { tenantId } });
        await prisma.stockMovement.deleteMany({ where: { tenantId } });
        await prisma.product.deleteMany({ where: { tenantId } });
        await prisma.user.deleteMany({ where: { tenantId } });
        await prisma.tenant.delete({ where: { id: tenantId } });
      })().catch((e: unknown) => {
        // Never mask a test's own result, but never hide a leaked tenant either.
        // eslint-disable-next-line no-console
        console.error(`W-1504 PR-5c spec cleanup failed for tenant ${tenantId}:`, e);
      });
    }
    await prisma?.$disconnect();
  }, 120_000);

  interface World {
    tenantId: string;
    userId: string;
  }

  async function world(label: string): Promise<World> {
    seq += 1;
    const slug = assertTestTenant(
      `qa-w1504p5c-${RUN}-${seq}-${label}`,
      "set-cost-audit.db.spec.ts",
    );
    const t = await prisma.tenant.create({ data: { slug, name: `acme ${slug}` } });
    tenantIds.push(t.id);
    const user = await prisma.user.create({
      data: { email: `${slug}@example.invalid`, username: slug, role: "OPERATOR", tenantId: t.id },
    });
    return { tenantId: t.id, userId: user.id };
  }

  const seedProduct = (w: World, name: string, extra: Record<string, unknown> = {}) =>
    prisma.product.create({
      data: {
        tenantId: w.tenantId,
        name,
        unit: "ea",
        pricePerUnit: 10,
        currentStock: 5,
        costingMethod: "STANDARD",
        standardCost: 3,
        ...extra,
      } as never,
    });
  const inTenant = <T>(w: World, fn: () => Promise<T>) => tenantCtx.run(w.tenantId, fn);
  const costRows = (w: World, entityId?: string) =>
    prisma.auditLog.findMany({
      where: {
        tenantId: w.tenantId,
        action: "product.cost-changed",
        ...(entityId ? { entityId } : {}),
      },
      orderBy: { createdAt: "asc" },
    });
  const productOf = (id: string) => prisma.product.findUniqueOrThrow({ where: { id } });

  it("PC-1 (red today) Set cost on a STANDARD product writes ONE row at 4 dp, via STAFF, in its tx", async () => {
    const w = await world("single");
    const p = await seedProduct(w, "Widget");

    await inTenant(w, () => inventory.setCostBasis(p.id, { unitCost: 4.12345 }, w.userId));

    expect(Number((await productOf(p.id)).standardCost)).toBe(4.1235);
    const rows = await costRows(w, p.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      userId: w.userId,
      impersonatedBy: null,
      entityType: "Product",
      entityId: p.id,
    });
    expect(rows[0].meta).toMatchObject({
      via: "STAFF",
      before: { standardCost: 3 },
      after: { standardCost: 4.1235 },
    });
  });

  it("PC-2 a support session's Set cost names the impersonator on the row", async () => {
    const w = await world("support");
    const p = await seedProduct(w, "Widget");

    await inTenant(w, () =>
      inventory.setCostBasis(p.id, { unitCost: 6 }, w.userId, "sa-operator-1"),
    );

    const rows = await costRows(w, p.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ userId: w.userId, impersonatedBy: "sa-operator-1" });
    expect(rows[0].meta).toMatchObject({ via: "STAFF", after: { standardCost: 6 } });
  });

  it("PC-3 the same cost at 4 dp writes no row; a STANDARD product with no cost yet writes before null", async () => {
    const w = await world("same");
    const same = await seedProduct(w, "Same");
    const blank = await seedProduct(w, "Blank", { standardCost: null });

    await inTenant(w, () => inventory.setCostBasis(same.id, { unitCost: 3.00004 }, w.userId));
    await inTenant(w, () => inventory.setCostBasis(blank.id, { unitCost: 2.5 }, w.userId));

    expect(await costRows(w, same.id)).toHaveLength(0);
    const rows = await costRows(w, blank.id);
    expect(rows).toHaveLength(1);
    expect(rows[0].meta).toMatchObject({
      before: { standardCost: null },
      after: { standardCost: 2.5 },
    });
  });

  // W-3902: until then this pinned "writes no row"; the average is a cost like the standard one, so it has a history too.
  it.each(["AVCO", "FIFO"])(
    "PC-4 (W-3902) Set cost on a %s product leaves standardCost alone and writes one averageCost row",
    async (costingMethod) => {
      const w = await world("avco");
      const p = await seedProduct(w, "Avco", { costingMethod, averageCost: 2 });

      await inTenant(w, () => inventory.setCostBasis(p.id, { unitCost: 9 }, w.userId));

      const after = await productOf(p.id);
      expect(Number(after.averageCost)).toBe(9);
      expect(Number(after.standardCost)).toBe(3);
      const rows = await costRows(w);
      expect(rows).toHaveLength(1);
      expect((rows[0].meta as any).before).toEqual({ averageCost: 2 });
      expect((rows[0].meta as any).after).toEqual({ averageCost: 9 });
    },
  );

  it("PC-4b (W-3902) an average product: no cost yet reads null, 0 is a cost, the same cost again writes none", async () => {
    const w = await world("avco-edge");
    const p = await seedProduct(w, "Avco", { costingMethod: "AVCO", averageCost: null });
    const set = (unitCost: number) =>
      inTenant(w, () => inventory.setCostBasis(p.id, { unitCost }, w.userId));

    await set(0);
    await set(0.0125);
    await set(0.01251);

    const rows = await costRows(w, p.id);
    expect(rows.map((r) => [(r.meta as any).before, (r.meta as any).after])).toEqual([
      [{ averageCost: null }, { averageCost: 0 }],
      [{ averageCost: 0 }, { averageCost: 0.0125 }],
    ]);
  });

  it("PC-4c (W-3902) a STANDARD product still valued at its average: the row says that cost, not none", async () => {
    const w = await world("std-avg");
    const p = await seedProduct(w, "Std", { standardCost: null, averageCost: 6 });

    await inTenant(w, () => inventory.setCostBasis(p.id, { unitCost: 1 }, w.userId));

    const rows = await costRows(w, p.id);
    expect(rows).toHaveLength(1);
    expect((rows[0].meta as any).before).toEqual({ standardCost: 6 });
    expect((rows[0].meta as any).after).toEqual({ standardCost: 1 });
  });

  it("PC-4d (W-3902) two Set costs at once: each row starts at the cost the other left (read under the lock)", async () => {
    const w = await world("avco-race");
    const p = await seedProduct(w, "Avco", { costingMethod: "AVCO", averageCost: 2 });

    await inTenant(w, () =>
      Promise.all([5, 7].map((unitCost) => inventory.setCostBasis(p.id, { unitCost }, w.userId))),
    );

    const steps = (await costRows(w, p.id)).map((r) => [
      (r.meta as any).before.averageCost,
      (r.meta as any).after.averageCost,
    ]);
    const last = Number((await productOf(p.id)).averageCost);
    const first = last === 7 ? 5 : 7;
    expect(steps).toHaveLength(2);
    expect(steps).toEqual(
      expect.arrayContaining([
        [2, first],
        [first, last],
      ]),
    );
  });

  it("PC-5 bulk Set cost writes one row per product whose cost moved, with the impersonator", async () => {
    const w = await world("bulk");
    const moved = await seedProduct(w, "Moved");
    const kept = await seedProduct(w, "Kept");
    const average = await seedProduct(w, "Average", { costingMethod: "AVCO", averageCost: 6 });
    const same = await seedProduct(w, "Same", { costingMethod: "AVCO", averageCost: 4 });

    await inTenant(w, () =>
      inventory.bulkSetCostBasis(
        {
          items: [
            { productId: moved.id, unitCost: 7.25 },
            { productId: kept.id, unitCost: 3 },
            { productId: average.id, unitCost: 1 },
            { productId: same.id, unitCost: 4 },
          ],
        } as never,
        w.userId,
        "sa-operator-2",
      ),
    );

    expect(await costRows(w)).toHaveLength(2);
    expect((await costRows(w, average.id))[0].meta).toMatchObject({
      before: { averageCost: 6 },
      after: { averageCost: 1 },
    });
    const rows = await costRows(w, moved.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      entityId: moved.id,
      userId: w.userId,
      impersonatedBy: "sa-operator-2",
    });
    expect(rows[0].meta).toMatchObject({
      via: "STAFF",
      before: { standardCost: 3 },
      after: { standardCost: 7.25 },
    });
  });

  it.each([
    ["STANDARD", { standardCost: 3 }, { standardCost: 4.5 }],
    ["AVCO", { averageCost: 6 }, { averageCost: 4.5 }], // W-3902
  ])(
    "PC-6 a stock count's cost correction (%s) writes the row via STAFF with the counter's impersonator",
    async (costingMethod, before, after) => {
      const w = await world("count");
      const p = await seedProduct(w, "Counted", { costingMethod, averageCost: 6 });
      const session = await prisma.stockCountSession.create({
        data: { tenantId: w.tenantId, startedById: w.userId, name: "acme count" },
      });
      await prisma.stockCountLine.create({
        data: {
          tenantId: w.tenantId,
          sessionId: session.id,
          productId: p.id,
          mode: "REPLACE",
          countedQty: 5,
          expectedQty: 5,
          unitCostOverride: 4.5,
          countedById: w.userId,
        },
      });

      await inTenant(w, () =>
        inventory.commitStockCountSession(session.id, {} as never, {
          sub: w.userId,
          impersonatedBy: "sa-operator-3",
        }),
      );

      expect(await productOf(p.id).then((q) => Number(q.averageCost))).toBe(4.5);
      const rows = await costRows(w, p.id);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ userId: w.userId, impersonatedBy: "sa-operator-3" });
      expect(rows[0].meta).toMatchObject({
        via: "STAFF",
        before,
        after,
      });
    },
  );

  it.each(["STANDARD", "AVCO"])(
    "PC-7 (%s) the row is in the cost write's transaction: a failed audit write leaves the old cost and no movement",
    async (costingMethod) => {
      const w = await world("atomic");
      const p = await seedProduct(w, "Atomic", { costingMethod, averageCost: 6 });
      jest.spyOn(auditEvent, "writeAuditEvent").mockRejectedValueOnce(new Error("audit down"));

      await expect(
        inTenant(w, () => inventory.setCostBasis(p.id, { unitCost: 8 }, w.userId)),
      ).rejects.toThrow("audit down");

      expect(Number((await productOf(p.id)).standardCost)).toBe(3);
      expect(Number((await productOf(p.id)).averageCost)).toBe(6);
      expect(await prisma.stockMovement.count({ where: { productId: p.id } })).toBe(0);
      expect(await costRows(w, p.id)).toHaveLength(0);
    },
  );

  // R-660 F1 (r2-b, R660-1/R660-2): a bulk Set cost naming one product twice read a stale "before" (one locked read for
  // the whole batch) and could leave a trail that disagrees with the stored cost. Ruling: refuse it, 400, nothing written.
  it.each([
    ["PC-8 (R660-1) [p 5, p 7] from 3", 5, 7],
    ["PC-9 (R660-2) [p 5, p 3] from 3", 5, 3],
  ])(
    "%s is a 400 SET_COST_DUPLICATE_PRODUCT: no row, no movement, cost unchanged",
    async (_n, a, b) => {
      const w = await world("dup");
      const p = await seedProduct(w, "Twice");

      const err = await inTenant(w, () =>
        inventory.bulkSetCostBasis(
          {
            items: [
              { productId: p.id, unitCost: a },
              { productId: p.id, unitCost: b },
            ],
          } as never,
          w.userId,
        ),
      ).catch((e: unknown) => e);

      expect((err as { getStatus?: () => number }).getStatus?.()).toBe(400);
      expect((err as { getResponse: () => unknown }).getResponse()).toMatchObject({
        code: "SET_COST_DUPLICATE_PRODUCT",
      });
      expect(await costRows(w)).toHaveLength(0);
      expect(Number((await productOf(p.id)).standardCost)).toBe(3);
      expect(
        await prisma.stockMovement.count({ where: { tenantId: w.tenantId, productId: p.id } }),
      ).toBe(0);
    },
  );
});
