/**
 * W-3902, unit level: Set cost leaves ONE `product.cost-changed` row for every costing method, with the cost the product
 * had under the lock. The same rows against real Postgres: `set-cost-audit.db.spec.ts`.
 */
import { Test } from "@nestjs/testing";
import { Prisma } from "@prisma/client";
import { InventoryService } from "./inventory.service";
import { PrismaService } from "../prisma/prisma.service";
import { createMockPrisma } from "../testing/prisma-mock";
import { StockAlertService } from "../stock-alerts/stock-alert.service";
import { wireStockHelper } from "./testing/stock-helper-mock";
import * as auditEvent from "../audit/audit-event";

const D = (n: number | null) => (n === null ? null : new Prisma.Decimal(n));

describe("Set cost writes its history row (W-3902)", () => {
  let service: InventoryService;
  let prisma: ReturnType<typeof createMockPrisma>;
  let written: jest.SpyInstance;

  beforeEach(async () => {
    prisma = createMockPrisma();
    wireStockHelper(prisma);
    written = jest.spyOn(auditEvent, "writeAuditEvent").mockResolvedValue(undefined as never);
    const module = await Test.createTestingModule({
      providers: [
        InventoryService,
        { provide: PrismaService, useValue: prisma },
        { provide: StockAlertService, useValue: { fireForProducts: jest.fn() } },
      ],
    }).compile();
    service = module.get(InventoryService);
  });
  afterEach(() => jest.restoreAllMocks());

  const product = (costingMethod: string, average: number | null, standard: number | null) => ({
    id: "prod-1",
    name: "Acme Cola",
    kind: "STANDARD",
    unit: "Each",
    unitsPerBox: null,
    currentStock: D(10),
    costingMethod,
    averageCost: D(average),
    standardCost: D(standard),
  });

  it.each([
    ["AVCO", 6, 3, { averageCost: 6 }, { averageCost: 1 }],
    ["FIFO", 6, null, { averageCost: 6 }, { averageCost: 1 }],
    ["LAST_COST", 0, null, { averageCost: 0 }, { averageCost: 1 }],
    ["AVCO", null, 3, { averageCost: null }, { averageCost: 1 }],
    ["STANDARD", 6, 3, { standardCost: 3 }, { standardCost: 1 }],
    ["STANDARD", null, null, { standardCost: null }, { standardCost: 1 }],
    // valued at its average until a standard cost is typed: that is the cost being replaced
    ["STANDARD", 6, null, { standardCost: 6 }, { standardCost: 1 }],
  ])("%s, average %s, standard %s: %j to %j", async (method, avg, std, before, after) => {
    prisma.product.findUnique.mockResolvedValue(product(method, 99, 99)); // the read before the lock is stale
    prisma.product.findMany.mockResolvedValue([product(method, avg, std)]);
    await service.setCostBasis("prod-1", { unitCost: 1 }, "user-1", "support-1");
    expect(written).toHaveBeenCalledTimes(1);
    expect(written.mock.calls[0][1]).toMatchObject({
      action: "product.cost-changed",
      entity: { type: "Product", id: "prod-1" },
      actor: { userId: "user-1", impersonatedBy: "support-1", via: "STAFF" },
      before,
      after,
    });
    expect(Object.keys(written.mock.calls[0][1].after)).toEqual(Object.keys(after));
  });

  it.each([
    ["AVCO", 1.00004],
    ["STANDARD", 1],
  ])("%s: the same cost at 4 decimals writes none", async (method, cost) => {
    const p = product(method, 1, 1);
    prisma.product.findUnique.mockResolvedValue(p);
    prisma.product.findMany.mockResolvedValue([p]);
    await service.setCostBasis("prod-1", { unitCost: cost }, "user-1");
    expect(written).not.toHaveBeenCalled();
  });

  it("bulk: one row for each product whose cost moved", async () => {
    const rows = [
      product("AVCO", 6, null),
      { ...product("STANDARD", 2, 3), id: "prod-2" },
      { ...product("AVCO", 4, null), id: "prod-3" },
    ];
    prisma.product.findMany.mockResolvedValue(rows);
    await service.bulkSetCostBasis(
      {
        items: [
          { productId: "prod-1", unitCost: 1 },
          { productId: "prod-2", unitCost: 1 },
          { productId: "prod-3", unitCost: 4 },
        ],
      } as never,
      "user-1",
    );
    expect(written.mock.calls.map(([, e]) => [e.entity.id, e.before, e.after])).toEqual([
      ["prod-1", { averageCost: 6 }, { averageCost: 1 }],
      ["prod-2", { standardCost: 3 }, { standardCost: 1 }],
    ]);
  });
});
