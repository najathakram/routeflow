jest.mock("../common/db-locks", () => ({
  ...jest.requireActual("../common/db-locks"),
  withAdvisoryLock: async (_o: unknown, fn: () => Promise<unknown>) => ({
    acquired: true,
    value: await fn(),
  }),
}));

import { Test, TestingModule } from "@nestjs/testing";
import { BadRequestException } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { InventoryService } from "./inventory.service";
import { setPoLotExpiry } from "./lot-expiry";
import { PrismaService } from "../prisma/prisma.service";
import { createMockPrisma } from "../testing/prisma-mock";
import { StockAlertService } from "../stock-alerts/stock-alert.service";
import { wireStockHelper, StockHelperMock } from "./testing/stock-helper-mock";

/**
 * W-2481: the expiry day survives a PO re-apply (the earliest of a product's dated lots), and a
 * header-class `lotExpiry` corrects it with no stock movement, under the PO lock. Mocked twin of
 * the DB-lane spec lot-expiry.db.spec.ts.
 */
const D = (n: number | string) => new Prisma.Decimal(n);
const PO_NUMBER = "PO-2026-0001";
const SEPT_5 = new Date("2026-09-05T10:00:00.000Z");
const day = (s: string) => new Date(`${s}T00:00:00.000Z`);

const mv = {
  id: "mv-1",
  productId: "prod-1",
  type: "PURCHASE",
  quantity: D(10),
  unitCost: D(2),
  supplierId: "sup-1",
  reference: PO_NUMBER,
  notes: null as string | null,
  createdAt: SEPT_5,
  effectiveAt: SEPT_5,
};
const lot = (id: string, qty: number, expiryDate: Date | null) => ({
  id,
  productId: "prod-1",
  qty: D(qty),
  remainingQty: D(qty),
  purchaseDate: SEPT_5,
  expiryDate,
});

describe("InventoryService.updatePurchaseOrder: lot expiry (W-2481)", () => {
  let service: InventoryService;
  let prisma: ReturnType<typeof createMockPrisma>;
  let stock: StockHelperMock;

  beforeEach(async () => {
    prisma = createMockPrisma();
    stock = wireStockHelper(prisma, { track: true });
    (prisma.tenantTransaction as jest.Mock).mockImplementation((fn: any) =>
      fn(stock.wrapTx({ ...prisma, $executeRaw: jest.fn().mockResolvedValue(0) })),
    );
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
    service = module.get(InventoryService);

    prisma.purchaseOrder.findUnique.mockResolvedValue({
      id: "po-1",
      poNumber: PO_NUMBER,
      supplierId: "sup-1",
      status: "RECEIVED",
      items: [
        {
          id: "poi-1",
          poId: "po-1",
          productId: "prod-1",
          qtyOrdered: D(10),
          qtyReceived: D(10),
          unitCost: D(2),
          totalCost: D(20),
          sku: null,
          packSize: null,
        },
      ],
    });
    prisma.purchaseOrder.update.mockResolvedValue({});
    prisma.purchaseOrder.findUniqueOrThrow.mockResolvedValue({ id: "po-1" });
    prisma.product.findMany.mockResolvedValue([
      { id: "prod-1", name: "Soda", kind: "SIMPLE", isTobacco: false, trackedCategoryId: null },
    ]);
    prisma.product.findUnique.mockResolvedValue({
      id: "prod-1",
      name: "Soda",
      currentStock: D(10),
      averageCost: D(2),
      costingMethod: "AVCO",
    });
    prisma.stockMovement.findMany.mockResolvedValue([mv]);
    prisma.stockMovement.count.mockResolvedValue(0);
    prisma.vendorBill.findFirst.mockResolvedValue(null);
    prisma.stockLot.updateMany.mockResolvedValue({ count: 1 });
  });

  const reapply = () =>
    service.updatePurchaseOrder(
      "po-1",
      {
        reapplyInventory: true,
        items: [{ id: "poi-1", productId: "prod-1", qtyOrdered: 10, unitCost: 3 }],
      },
      "user-1",
    );
  const createdLot = () => prisma.stockLot.create.mock.calls[0][0].data;

  it("a re-apply keeps the lot's expiry date", async () => {
    prisma.stockLot.findMany.mockResolvedValue([lot("lot-1", 10, day("2027-01-10"))]);
    await reapply();
    expect(createdLot().expiryDate).toEqual(day("2027-01-10"));
  });

  it("two receipts of one product re-apply to the earliest date", async () => {
    prisma.stockLot.findMany.mockResolvedValue([
      lot("lot-1", 5, day("2027-03-10")),
      lot("lot-2", 5, day("2027-01-10")),
    ]);
    await reapply();
    expect(createdLot().expiryDate).toEqual(day("2027-01-10"));
  });

  it("a re-apply of an undated lot writes no date key", async () => {
    prisma.stockLot.findMany.mockResolvedValue([lot("lot-1", 10, null)]);
    await reapply();
    expect(createdLot()).not.toHaveProperty("expiryDate");
  });

  it("lotExpiry changes the date with no stock movement", async () => {
    prisma.vendorBill.findFirst.mockResolvedValue({ billNumber: "VB-1" }); // live: a line edit would 409
    await service.updatePurchaseOrder(
      "po-1",
      { lotExpiry: [{ productId: "prod-1", expiryDate: "2027-02-01" }] },
      "user-1",
      false,
    );
    expect(prisma.stockLot.updateMany).toHaveBeenCalledWith({
      where: { reference: PO_NUMBER, productId: "prod-1" },
      data: { expiryDate: day("2027-02-01") },
    });
    expect(prisma.stockLot.deleteMany).not.toHaveBeenCalled();
    expect(prisma.stockLot.create).not.toHaveBeenCalled();
    expect(stock.written()).toHaveLength(0);
  });

  it("null clears the date", async () => {
    await service.updatePurchaseOrder(
      "po-1",
      { lotExpiry: [{ productId: "prod-1", expiryDate: null }] },
      "user-1",
    );
    expect(prisma.stockLot.updateMany.mock.calls[0][0].data).toEqual({ expiryDate: null });
  });

  it("an unreceived product, a repeated product, or items in the same PATCH is refused", async () => {
    const entry = { productId: "prod-1", expiryDate: "2027-02-01" };
    prisma.stockLot.updateMany.mockResolvedValue({ count: 0 });
    await expect(
      service.updatePurchaseOrder("po-1", { lotExpiry: [entry] }, "user-1"),
    ).rejects.toBeInstanceOf(BadRequestException);

    prisma.stockLot.updateMany.mockClear();
    await expect(
      service.updatePurchaseOrder("po-1", { lotExpiry: [entry, entry] }, "user-1"),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      service.updatePurchaseOrder(
        "po-1",
        {
          lotExpiry: [entry],
          items: [{ id: "poi-1", productId: "prod-1", qtyOrdered: 10, unitCost: 2 }],
          reapplyInventory: false,
        },
        "user-1",
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.stockLot.updateMany).not.toHaveBeenCalled();
  });

  it("an empty PO number or product id never reaches the update (it would re-date every lot)", async () => {
    const tx: any = { stockLot: { updateMany: jest.fn() } };
    await expect(setPoLotExpiry(tx, "", new Map([["prod-1", null]]))).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(setPoLotExpiry(tx, PO_NUMBER, new Map([["", null]]))).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(tx.stockLot.updateMany).not.toHaveBeenCalled();
  });
});
