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

  describe("Put back sets the old cost in today's pieces", () => {
    const ADMIN = { sub: "user-1", tenantId: "test-tenant", role: "TENANT_ADMIN" };
    const DAY = 86_400_000;
    const NOW = Date.parse("2026-12-20T10:00:00.000Z");
    const costLine = (field: string, before: number | null, over: object = {}) => ({
      id: "line-1",
      entityId: "prod-1",
      createdAt: new Date(NOW),
      meta: { v: 1, before: { [field]: before }, after: { [field]: 24 }, ...over },
    });
    const pack = (days: number, reading: string, to = 10, costAnswer?: string) => ({
      id: `pack-${days}`,
      entityId: "prod-1",
      createdAt: new Date(NOW + days * DAY),
      meta: { from: null, to, reading, marksCost: true, ...(costAnswer && { costAnswer }) },
    });
    const lineIs = (line: object | null, packs: object[] = []) => {
      prisma.auditLog.findFirst.mockResolvedValue(line);
      prisma.auditLog.findMany.mockResolvedValue(packs);
    };
    const putBack = (method = "AVCO", viewer: object = ADMIN, dto: object = {}) => {
      const p = product(method, 2.4, 2.4);
      prisma.product.findUnique.mockResolvedValue(p);
      prisma.product.findMany.mockResolvedValue([p]);
      // 20 is the figure a page opened before the pack still shows
      return (service.setCostBasis as (...a: unknown[]) => Promise<unknown>)(
        "prod-1",
        { unitCost: 20, putBackOf: "line-1", ...dto },
        "user-1",
        null,
        viewer,
      );
    };
    const saved = () => written.mock.calls.map(([, e]) => Object.values(e.after)[0]);

    it.each([
      ["a pack of 10, Boxes", "AVCO", "averageCost", [pack(1, "box")], 2],
      ["a pack of 10, Pieces", "AVCO", "averageCost", [pack(1, "piece")], 20],
      ["stock Pieces, cost per box", "AVCO", "averageCost", [pack(1, "piece", 10, "box")], 2],
      ["stock Boxes, cost per piece", "AVCO", "averageCost", [pack(1, "box", 10, "piece")], 20],
      ["the same on STANDARD", "STANDARD", "standardCost", [pack(1, "box", 10, "piece")], 20],
      ["two packs since", "AVCO", "averageCost", [pack(1, "box"), pack(2, "box", 4)], 0.5],
      ["one before, one since", "AVCO", "averageCost", [pack(-1, "box"), pack(2, "box", 4)], 5],
      ["both before", "AVCO", "averageCost", [pack(-2, "box"), pack(-1, "box", 4)], 20],
      ["no pack at all", "AVCO", "averageCost", [], 20],
      ["no pack at all, STANDARD", "STANDARD", "standardCost", [], 20],
    ])("%s (%s): one history row, the right cost", async (_n, method, field, packs, cost) => {
      lineIs(costLine(field, 20), packs);
      await putBack(method);
      expect(saved()).toEqual([cost]);
    });

    it.each([
      ["a pack of 10, Boxes", [pack(1, "box")], 2],
      ["stock Pieces, cost per box", [pack(1, "piece", 10, "box")], 2],
    ])(
      "a page that still asked for 20 (%s): nothing saved, today's figure comes back",
      async (_n, packs, now) => {
        lineIs(costLine("averageCost", 20), packs);
        await expect(putBack("AVCO", ADMIN, { shownCost: 20 })).rejects.toMatchObject({
          status: 409,
          response: { code: "PRODUCT_CHANGED_CONCURRENTLY", putBack: now },
        });
        expect(written).not.toHaveBeenCalled();
        await putBack("AVCO", ADMIN, { shownCost: now });
        expect(saved()).toEqual([now]);
      },
    );

    it.each([
      ["no pack", []],
      ["a pack of 10, Pieces", [pack(1, "piece")]],
    ])("a page that asked for 20 and %s since: one press saves 20", async (_n, packs) => {
      lineIs(costLine("averageCost", 20), packs);
      await putBack("AVCO", ADMIN, { shownCost: 20 });
      expect(saved()).toEqual([20]);
    });

    it("the line decides, not the figure or the size sent with it", async () => {
      lineIs(costLine("averageCost", 20), [pack(1, "box")]);
      await putBack("AVCO", ADMIN, { unitCost: 999, per: "pack", expectedFactor: 10 });
      expect(saved()).toEqual([2]);
    });

    it("the line and the pack answers are read after the product's lock, for this business and product", async () => {
      lineIs(costLine("averageCost", 20));
      const order: string[] = [];
      const lock = jest.spyOn(service, "lockProducts");
      lock.mockImplementation(async () => void order.push("lock"));
      prisma.auditLog.findFirst.mockImplementation(
        async () => (order.push("line"), costLine("averageCost", 20)),
      );
      prisma.auditLog.findMany.mockImplementation(async () => (order.push("packs"), []));
      await putBack();
      expect(order).toEqual(["lock", "line", "packs"]);
      expect(prisma.auditLog.findFirst.mock.calls[0][0].where).toEqual({
        id: "line-1",
        tenantId: "test-tenant",
        entityType: "Product",
        entityId: "prod-1",
        action: "product.cost-changed",
      });
    });

    it.each([
      ["no such line here", "AVCO", null, []],
      ["no old cost", "AVCO", costLine("averageCost", null), []],
      ["a standard cost on an average product", "AVCO", costLine("standardCost", 20), []],
      ["an average on a STANDARD product", "STANDARD", costLine("averageCost", 20), []],
      [
        "the pack save's own line",
        "STANDARD",
        costLine("standardCost", 3, { extra: { packSave: true } }),
        [pack(0, "box")],
      ],
    ])("%s: refused with a code, nothing written", async (_n, method, line, packs) => {
      lineIs(line, packs);
      await expect(putBack(method)).rejects.toMatchObject({
        status: 409,
        response: { code: "PRODUCT_CHANGED_CONCURRENTLY" },
      });
      expect(written).not.toHaveBeenCalled();
      expect(prisma.product.update).not.toHaveBeenCalled();
    });

    it.each([
      ["an operator whose rights can't be read", { ...ADMIN, role: "OPERATOR" }],
      ["a driver", { ...ADMIN, role: "DRIVER" }],
      ["nobody named", undefined],
    ])("%s may not put a cost back", async (_n, viewer) => {
      lineIs(costLine("averageCost", 20));
      await expect(putBack("AVCO", viewer ?? (null as never))).rejects.toMatchObject({
        status: 403,
      });
      expect(written).not.toHaveBeenCalled();
      expect(prisma.auditLog.findFirst).not.toHaveBeenCalled();
    });

    it("Set cost itself never reads the history and needs no viewer", async () => {
      lineIs(null);
      await putBack("AVCO", null as never, { putBackOf: undefined });
      expect(saved()).toEqual([20]);
      expect(prisma.auditLog.findFirst).not.toHaveBeenCalled();
    });
  });
});
