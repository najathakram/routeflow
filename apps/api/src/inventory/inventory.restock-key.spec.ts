import { Test } from "@nestjs/testing";
import { Prisma } from "@prisma/client";
import { InventoryService } from "./inventory.service";
import { PrismaService } from "../prisma/prisma.service";
import { IdempotencyService } from "../common/idempotency.service";
import { createMockPrisma } from "../testing/prisma-mock";
import { StockAlertService } from "../stock-alerts/stock-alert.service";
import { wireStockHelper } from "./testing/stock-helper-mock";

/** W-3289: the order recordPurchase takes around its Idempotency-Key, inside the stock tx. */

const mockOrder: string[] = [];
jest.mock("../common/product-locks", () => {
  const actual = jest.requireActual("../common/product-locks");
  return {
    ...actual,
    setStockLockTimeout: jest.fn(async (...a: unknown[]) => {
      mockOrder.push("timeout");
      return actual.setStockLockTimeout(...a);
    }),
  };
});

const D = (n: number) => new Prisma.Decimal(n);
const body = { productId: "prod-1", quantity: 10, unitCost: 5 } as never;

describe("W-3289 InventoryService.recordPurchase: Idempotency-Key", () => {
  it("R-10: lock limit, key lock, lookup, first stock write, save last; a repeat writes nothing and alerts nothing", async () => {
    const prisma = createMockPrisma();
    const stock = wireStockHelper(prisma);
    const row = {
      id: "prod-1",
      name: "Widget",
      kind: "STANDARD",
      isActive: true,
      currentStock: D(100),
      averageCost: D(2),
      costingMethod: "AVCO",
      unitsPerBox: null,
    };
    prisma.product.findUnique.mockResolvedValue(row);
    prisma.product.findUniqueOrThrow.mockResolvedValue({ currentStock: D(110) });
    prisma.product.findMany.mockResolvedValue([row]);
    prisma.stockMovement.count.mockResolvedValue(0);
    // the first stock write is the movement insert (the counter update and the lot follow it)
    prisma.stockMovement.create.mockImplementation((async () => {
      mockOrder.push("write");
    }) as never);

    // W-3351: what the repeat reads about the first save and the corrections since
    const createdAt = new Date("2026-12-28T09:40:00.000Z");
    prisma.stockMovement.findUnique.mockResolvedValue({ id: "mv-1", createdAt });
    prisma.stockMovement.aggregate.mockResolvedValue({
      _sum: { quantity: null },
      _max: { createdAt: null },
    });

    const store = new Map<string, unknown>();
    const idem = {
      hashFor: (key: string, tenantId: string | null, scope: string) =>
        `${tenantId}:${scope}:${key}`,
      acquireLock: jest.fn(async () => void mockOrder.push("lock")),
      check: jest.fn(async (key: string, tenantId: string | null, scope: string) => {
        mockOrder.push("check");
        return store.get(`${tenantId}:${scope}:${key}`) ?? null;
      }),
      save: jest.fn(async (key: string, tenantId: string | null, scope: string, v: unknown) => {
        mockOrder.push("save");
        store.set(`${tenantId}:${scope}:${key}`, JSON.parse(JSON.stringify(v)));
      }),
    };
    const mod = await Test.createTestingModule({
      providers: [
        InventoryService,
        { provide: PrismaService, useValue: prisma },
        { provide: IdempotencyService, useValue: idem },
        { provide: StockAlertService, useValue: { fireForProducts: jest.fn() } },
      ],
    }).compile();
    const service = mod.get(InventoryService);
    const alerts = jest.spyOn(service, "fireStockAlerts").mockImplementation(() => undefined);

    await service.recordPurchase(body, "user-1", "key-1");
    expect(mockOrder).toEqual(["timeout", "lock", "check", "write", "save"]);
    expect(idem.check).toHaveBeenCalledWith(
      expect.stringMatching(/^key-1:[0-9a-f]{64}$/),
      prisma.getTenantId(),
      "stock.purchase",
      expect.anything(),
    );

    mockOrder.length = 0;
    await expect(service.recordPurchase(body, "user-1", " key-1 ")).resolves.toMatchObject({
      replayed: true,
      stockNow: 110,
      savedAt: createdAt.toISOString(),
    });
    expect(mockOrder).toEqual(["timeout", "lock", "check"]);
    expect(stock.written()).toHaveLength(1);
    expect(prisma.stockLot.create).toHaveBeenCalledTimes(1);
    expect(prisma.product.update).toHaveBeenCalledTimes(1);
    expect(alerts).toHaveBeenCalledTimes(1);
  });
});
