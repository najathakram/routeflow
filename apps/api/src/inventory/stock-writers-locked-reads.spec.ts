// SA-767 L-2.2: `commitStockCountSession` holds a session-scoped advisory lock (db-locks, a real pg
// connection). These specs have no database, so the lock is a PASS-THROUGH that still runs the body.
jest.mock("../common/db-locks", () => ({
  ...jest.requireActual("../common/db-locks"),
  withAdvisoryLock: async (_opts: unknown, fn: () => Promise<unknown>) => ({
    acquired: true,
    value: await fn(),
  }),
}));

import { Test } from "@nestjs/testing";
import { Prisma } from "@prisma/client";
import { InventoryService } from "./inventory.service";
import { PrismaService } from "../prisma/prisma.service";
import { createMockPrisma } from "../testing/prisma-mock";
import { StockAlertService } from "../stock-alerts/stock-alert.service";
import { wireStockHelper, StockHelperMock } from "./testing/stock-helper-mock";

/**
 * SA-767 L-2 (B286 / #2840), unit level: a manual stock / cost writer takes the Product lock FIRST,
 * then decides from the row it reads INSIDE its tx - never from the validation read it made before
 * the tx (a concurrent writer may have moved it in between). The real-Postgres proof of each race is
 * `sa767-stock-writers.db.spec.ts`; this pins the shape cheaply on every unit run.
 */
const D = (n: number | string) => new Prisma.Decimal(n);
const row = (over: Record<string, unknown> = {}) => ({
  id: "prod-1",
  name: "Widget",
  kind: "STANDARD",
  isActive: true,
  currentStock: D(10),
  averageCost: D(2),
  costingMethod: "AVCO",
  unitsPerBox: null,
  ...over,
});

describe("stock writers read the LOCKED row, not the pre-tx read (SA-767 L-2)", () => {
  let service: InventoryService;
  let prisma: ReturnType<typeof createMockPrisma>;
  let lockStatement: jest.Mock;
  let stock: StockHelperMock;
  /** The helper's one insert (SA-927): ordering assertions use it where the old per-row create was. */
  const insert = () => (prisma.stockMovement as any).createManyAndReturn as jest.Mock;

  beforeEach(async () => {
    prisma = createMockPrisma();
    // SA-927: the real stock helper reads the LOCKED row from the stubs the test gives findUnique / findMany.
    stock = wireStockHelper(prisma);
    lockStatement = jest.fn().mockResolvedValue(0);
    (prisma.tenantTransaction as jest.Mock).mockImplementation((fn: any) =>
      fn(
        stock.wrapTx({
          ...prisma,
          $executeRaw: lockStatement,
          $queryRaw: jest.fn().mockResolvedValue([]),
        }),
      ),
    );
    prisma.stockMovement.count.mockResolvedValue(0);
    const mod = await Test.createTestingModule({
      providers: [
        InventoryService,
        { provide: PrismaService, useValue: prisma },
        {
          provide: StockAlertService,
          useValue: { fireForProducts: jest.fn().mockResolvedValue({ notified: 0 }) },
        },
      ],
    }).compile();
    service = mod.get(InventoryService);
    jest.spyOn(service, "fireStockAlerts").mockImplementation(() => undefined);
  });

  /** The `FOR UPDATE` statements among the raw calls (the helper's `SET LOCAL lock_timeout` is not one). */
  const lockCalls = () =>
    lockStatement.mock.calls
      .map((c, i) => ({
        sql: (c[0] as string[]).join("?"),
        order: lockStatement.mock.invocationCallOrder[i],
      }))
      .filter((c) => c.sql.includes("FOR NO KEY UPDATE"));

  /** The lock statement ran before the call number `n` (1-based) of `fn`. */
  const lockedBefore = (fn: jest.Mock, n: number) =>
    lockCalls()[0].order < fn.mock.invocationCallOrder[n - 1];

  it("recordPurchase blends from the locked 20 @ 3.00, not the stale 10 @ 2.00", async () => {
    prisma.product.findUnique
      .mockResolvedValueOnce(row()) // the validation read, before the tx
      .mockResolvedValue(row({ currentStock: D(20), averageCost: D(3) })); // the locked read
    prisma.product.update.mockResolvedValue({ currentStock: D(25) });

    await service.recordPurchase({ productId: "prod-1", quantity: 5, unitCost: 4 } as any, "u-1");

    // (20 * 3 + 5 * 4) / 25 = 3.20 (the stale row would give (10 * 2 + 5 * 4) / 15 = 2.6667)
    expect(prisma.product.update.mock.calls[0][0].data.averageCost.toString()).toBe("3.2");
    expect(stock.written()[0].avgCostAfter.toString()).toBe("3.2");
    expect(stock.written()[0].stockAfter.toString()).toBe("25");
    // the helper takes the lock (its `FOR UPDATE` statement) before it inserts and before it writes the counter
    expect(lockCalls()).toHaveLength(1);
    expect(lockedBefore(insert(), 1)).toBe(true);
    expect(lockedBefore(prisma.product.update, 1)).toBe(true);
  });

  it("recordAdjustment stamps the movement and the new lot with the LOCKED average", async () => {
    prisma.product.findUnique
      .mockResolvedValueOnce(row())
      .mockResolvedValue(row({ averageCost: D(3) }));
    prisma.product.update.mockResolvedValue({ currentStock: D(15) });

    await service.recordAdjustment({ productId: "prod-1", quantity: 5 } as any, "u-1");

    expect(stock.written()[0].avgCostAfter.toString()).toBe("3");
    expect(prisma.stockLot.create.mock.calls[0][0].data.unitCost.toString()).toBe("3");
    expect(lockedBefore(insert(), 1)).toBe(true);
  });

  it("a count REPLACE is counted minus the LOCKED stock, written as the absolute locked stock plus that delta", async () => {
    // validation read: 100 on hand; by the time the lock is granted a sale left 70
    prisma.product.findMany
      .mockResolvedValueOnce([row({ currentStock: D(100) })])
      .mockResolvedValue([row({ currentStock: D(70) })]);
    prisma.product.update.mockResolvedValue({ currentStock: D(90) });

    await service.commitStockCount(
      { sessionId: "s-1", items: [{ productId: "prod-1", quantity: 90, mode: "REPLACE" }] } as any,
      "u-1",
    );

    // SA-927: one absolute write of the helper's fold (locked 70 + 20), never an increment
    expect(prisma.product.update.mock.calls[0][0].data.currentStock.toString()).toBe("90");
    const movement = stock.written()[0];
    expect(movement.quantity.toString()).toBe("20");
    expect(movement.stockAfter.toString()).toBe("90");
    expect(lockedBefore(prisma.product.findMany, 2)).toBe(true);
    // the up-front statement, then the helper's re-lock of the same row (held already: a no-op)
    expect(lockCalls()).toHaveLength(2);
    expect(lockedBefore(insert(), 1)).toBe(true);
  });

  it("the movement's stockAfter is the helper's fold of the LOCKED stock and the delta (no second counter read)", async () => {
    prisma.product.findMany.mockResolvedValue([row({ currentStock: D(70) })]);

    await service.commitStockCount(
      { sessionId: "s-2", items: [{ productId: "prod-1", quantity: 90, mode: "REPLACE" }] } as any,
      "u-1",
    );

    expect(stock.written()[0].stockAfter.toString()).toBe("90");
  });

  it("setCostBasis stamps stockAfter from the locked row, after the lock", async () => {
    prisma.product.findUnique.mockResolvedValue(row({ currentStock: D(100) }));
    prisma.product.findMany.mockResolvedValue([row({ currentStock: D(70) })]);
    prisma.product.update.mockResolvedValue({ currentStock: D(70) });

    await service.setCostBasis("prod-1", { unitCost: 5 } as any, "u-1");

    expect(stock.written()[0].stockAfter.toString()).toBe("70");
    expect(lockedBefore(prisma.product.findMany, 1)).toBe(true);
  });

  it("bulkSetCostBasis takes ONE lock statement for every product", async () => {
    const rows = [row(), row({ id: "prod-2", name: "Sugar" })];
    prisma.product.findMany.mockResolvedValue(rows);
    prisma.product.update.mockResolvedValue({ currentStock: D(10) });

    await service.bulkSetCostBasis(
      {
        items: [
          { productId: "prod-1", unitCost: 2 },
          { productId: "prod-2", unitCost: 3 },
        ],
      } as any,
      "u-1",
    );

    // ONE up-front statement over every product, before any write; the helper then re-locks each product it
    // writes (rows this tx already holds: a no-op), so no statement after the first takes a new lock.
    const calls = lockCalls();
    expect(calls).toHaveLength(1 + 2);
    expect(lockedBefore(insert(), 1)).toBe(true);
    const firstLockValues = lockStatement.mock.calls
      .filter((c) => (c[0] as string[]).join("?").includes("FOR NO KEY UPDATE"))[0]
      .slice(1)
      .flat();
    expect(firstLockValues).toEqual(expect.arrayContaining(["prod-1", "prod-2"]));
    expect(stock.written()).toHaveLength(2);
  });

  it("a session commit locks every counted product once, before the cost row and the adjustment", async () => {
    prisma.stockCountSession.findUnique.mockResolvedValue({
      id: "sess-1",
      status: "OPEN",
      lines: [
        {
          id: "l-1",
          productId: "prod-1",
          mode: "REPLACE",
          countedQty: D(90),
          expectedQty: D(100),
          unitCostOverride: D(5),
        },
        {
          id: "l-2",
          productId: "prod-2",
          mode: "ADD",
          countedQty: D(4),
          expectedQty: D(6),
          unitCostOverride: null,
        },
      ],
    });
    prisma.stockCountSession.updateMany.mockResolvedValue({ count: 1 });
    const rows = [
      row({ currentStock: D(70) }),
      row({ id: "prod-2", name: "Sugar", currentStock: D(6) }),
    ];
    prisma.product.findMany.mockResolvedValue(rows);
    // the update persists into the rows the helper's next locked read returns, as the DB does: the
    // corrected cost written by the cost row is the average the adjustment row is stamped with
    prisma.product.update.mockImplementation(async ({ where, data }: any) => {
      const r: any = rows.find((x) => x.id === where.id);
      if (r && data?.averageCost !== undefined) r.averageCost = data.averageCost;
      if (r && data?.currentStock !== undefined) r.currentStock = data.currentStock;
      return { currentStock: D(90) };
    });

    await service.commitStockCountSession("sess-1", {} as any, { sub: "u-1" });

    // the up-front statement over both products, then one re-lock per helper call (the cost row, the adjustments)
    expect(lockCalls()).toHaveLength(1 + 2);
    expect(lockedBefore(insert(), 1)).toBe(true);
    const types = stock.written().map((d) => d.type);
    expect(types).toEqual(["COST_BASIS", "ADJUSTMENT", "ADJUSTMENT"]);
    // the REPLACE line: 90 counted - 100 expected = -10 (the locked 70 is NOT the base: a sale after
    // the count survives), valued at the corrected 5.00
    const adj = stock.written()[1];
    expect(adj.quantity.toString()).toBe("-10");
    expect(adj.avgCostAfter.toString()).toBe("5");
    expect(lockedBefore(prisma.product.update, 1)).toBe(true);
  });

  it("countProduct SET is counted minus the LOCKED stock, written as the helper's fold (SA-828)", async () => {
    // validation read + the date gate's flag read: 100 on hand; by the time the lock is granted a sale left 70.
    // The count is DATED: since row 563 (#3673) the gate reads product flags only for a person-chosen
    // date, so an undated count has no flag read (the twin below).
    prisma.product.findUnique.mockResolvedValue(row({ currentStock: D(100), unitsPerBox: null }));
    prisma.product.findMany
      .mockResolvedValueOnce([row({ currentStock: D(100) })])
      .mockResolvedValue([row({ currentStock: D(70) })]);
    prisma.product.update.mockResolvedValue({ currentStock: D(90) });

    await service.countProduct(
      "prod-1",
      {
        mode: "SET",
        parts: [{ quantity: 90 }],
        reason: "COUNT_CORRECTION",
        effectiveDate: "2026-10-01",
      } as any,
      "u-1",
    );

    // SA-927: one absolute write of the helper's fold (locked 70 + 20), never an increment
    expect(prisma.product.update.mock.calls[0][0].data.currentStock.toString()).toBe("90");
    const movement = stock.written()[0];
    expect(movement.quantity.toString()).toBe("20");
    expect(movement.stockAfter.toString()).toBe("90");
    // findMany calls: 1 the SA-802 date gate's flag read, 2 the locked read.
    expect(lockedBefore(prisma.product.findMany, 2)).toBe(true);
    // the up-front statement, then the helper's re-lock of the same row (held already: a no-op)
    expect(lockCalls()).toHaveLength(2);
  });

  it("an undated countProduct SET: the first findMany IS the locked read (no date-gate read)", async () => {
    prisma.product.findUnique.mockResolvedValue(row({ currentStock: D(100), unitsPerBox: null }));
    prisma.product.findMany.mockResolvedValue([row({ currentStock: D(70) })]);
    prisma.product.update.mockResolvedValue({ currentStock: D(90) });

    await service.countProduct(
      "prod-1",
      { mode: "SET", parts: [{ quantity: 90 }], reason: "COUNT_CORRECTION" } as any,
      "u-1",
    );

    expect(prisma.product.update.mock.calls[0][0].data.currentStock.toString()).toBe("90");
    expect(prisma.product.findMany).toHaveBeenCalledTimes(1);
    expect(lockedBefore(prisma.product.findMany, 1)).toBe(true);
    expect(lockCalls()).toHaveLength(2);
  });
});
