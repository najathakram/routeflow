import { Test } from "@nestjs/testing";
import { Prisma } from "@prisma/client";
import { InventoryService } from "./inventory.service";
import { PrismaService } from "../prisma/prisma.service";
import { createMockPrisma } from "../testing/prisma-mock";
import { StockAlertService } from "../stock-alerts/stock-alert.service";
import { wireStockHelper } from "./testing/stock-helper-mock";

/** W-2481: the expiry day typed at PO receive lands on the lot; a line with no date writes no key. */
const D = (n: number | string) => new Prisma.Decimal(n);
const line = (id: string, productId: string) => ({
  id,
  productId,
  qtyOrdered: D(10),
  qtyReceived: D(0),
  unitCost: D(2),
  packSize: null,
  unitLabel: null,
});

async function receive(entries: any[]) {
  const prisma = createMockPrisma();
  wireStockHelper(prisma);
  prisma.purchaseOrder.findUnique.mockResolvedValue({
    id: "po-1",
    poNumber: "PO-2026-0007",
    supplierId: "sup-1",
    status: "SENT",
    items: [line("poi-a", "prod-p"), line("poi-b", "prod-q")],
  });
  prisma.purchaseOrder.update.mockResolvedValue({ id: "po-1", status: "PARTIAL" });
  prisma.product.findUnique.mockImplementation(async (a: any) => ({
    id: a.where.id,
    name: "Soda",
    currentStock: D(0),
    averageCost: null,
    costingMethod: "AVCO",
    unitsPerBox: null,
  }));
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
  const service = mod.get(InventoryService);
  jest.spyOn(service, "fireStockAlerts").mockImplementation(() => undefined);
  const error = await service.receivePurchaseOrder("po-1", { items: entries } as any, "u").then(
    () => null,
    (x) => x,
  );
  return { error, prisma, lots: prisma.stockLot.create.mock.calls.map((c: any) => c[0].data) };
}

describe("receivePurchaseOrder: expiry date (W-2481)", () => {
  it("a receive line with a date stores it on the lot; a line without one writes no expiry key", async () => {
    const { error, lots } = await receive([
      { itemId: "poi-a", receivedQty: 4, expiryDate: "2027-01-15" },
      { itemId: "poi-b", receivedQty: 2 },
    ]);
    expect(error).toBeNull();
    expect(lots).toHaveLength(2);
    expect(lots[0].expiryDate).toEqual(new Date("2027-01-15T00:00:00.000Z"));
    expect(lots[1]).not.toHaveProperty("expiryDate");
  });

  it("a past expiry date still receives", async () => {
    const past = new Date(Date.now() - 30 * 86_400_000).toISOString().slice(0, 10);
    const { error, lots } = await receive([{ itemId: "poi-a", receivedQty: 4, expiryDate: past }]);
    expect(error).toBeNull();
    expect(lots).toHaveLength(1);
    expect(lots[0].expiryDate).toEqual(new Date(`${past}T00:00:00.000Z`));
  });

  it("a date out of range is a 400 and writes nothing", async () => {
    const { error, prisma } = await receive([
      { itemId: "poi-a", receivedQty: 4, expiryDate: "2207-01-15" },
    ]);
    expect(error?.getStatus?.()).toBe(400);
    expect(prisma.stockLot.create).not.toHaveBeenCalled();
  });
});
