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
import { PrismaService } from "../prisma/prisma.service";
import { createMockPrisma } from "../testing/prisma-mock";
import { StockAlertService } from "../stock-alerts/stock-alert.service";
import { wireStockHelper } from "./testing/stock-helper-mock";

/**
 * W-1484 PR1: internal notes on purchase order lines. `lineNotes` is a HEADER-class writer: it never
 * sets `editsLines`, so no live-bill 409, no re-apply question and no cost-hidden refusal. The ids are
 * validated under the PO lock before any write, and the note rides the parent's nested item update.
 * Mocked-tx twin of inventory.po-edit.spec.ts; the legacy null-tenant proof is in inventory.po-edit.db.spec.ts.
 */

const D = (n: number | string) => new Prisma.Decimal(n);

const poLine = (o: Record<string, unknown> = {}) => ({
  id: "poi-1",
  poId: "po-1",
  productId: "prod-1",
  qtyOrdered: D(10),
  qtyReceived: D(10),
  unitCost: D(3),
  totalCost: D(30),
  sku: null,
  packSize: null,
  note: null,
  ...o,
});

const po = (o: Record<string, unknown> = {}) => ({
  id: "po-1",
  poNumber: "PO-2026-0001",
  supplierId: "sup-1",
  status: "RECEIVED",
  items: [poLine()],
  ...o,
});

describe("InventoryService.updatePurchaseOrder: line notes (W-1484)", () => {
  let service: InventoryService;
  let prisma: ReturnType<typeof createMockPrisma>;

  beforeEach(async () => {
    prisma = createMockPrisma();
    const stock = wireStockHelper(prisma, { track: true });
    (prisma.tenantTransaction as jest.Mock).mockImplementation((fn: any) =>
      fn(
        stock.wrapTx({
          ...prisma,
          $executeRaw: jest.fn().mockResolvedValue(0),
        }),
      ),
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

    prisma.purchaseOrder.update.mockResolvedValue({});
    prisma.purchaseOrder.findUniqueOrThrow.mockResolvedValue({ id: "po-1" });
    prisma.product.findMany.mockResolvedValue([{ id: "prod-1" }, { id: "prod-2" }]);
    prisma.vendorBill.findFirst.mockResolvedValue(null);
  });

  const nestedUpdates = () => prisma.purchaseOrder.update.mock.calls[0][0].data.items.update;
  const expectNoWrite = () => expect(prisma.purchaseOrder.update).not.toHaveBeenCalled();
  const keepLine = (o: Record<string, unknown> = {}) => ({
    id: "poi-1",
    productId: "prod-1",
    qtyOrdered: 10,
    unitCost: 3,
    ...o,
  });

  it("a lineNotes-only save writes the note through the PO update", async () => {
    prisma.purchaseOrder.findUnique.mockResolvedValue(po({ status: "DRAFT" }));
    await service.updatePurchaseOrder(
      "po-1",
      { lineNotes: [{ id: "poi-1", note: "check dates" }] },
      "u",
    );
    expect(prisma.purchaseOrder.update).toHaveBeenCalledTimes(1);
    expect(prisma.purchaseOrder.update.mock.calls[0][0].where).toEqual({ id: "po-1" });
    expect(nestedUpdates()).toEqual([{ where: { id: "poi-1" }, data: { note: "check dates" } }]);
  });

  it("a lineNotes-only save on a RECEIVED PO with a live bill needs no reapplyInventory and gets no 409", async () => {
    prisma.purchaseOrder.findUnique.mockResolvedValue(po({ status: "RECEIVED" }));
    prisma.vendorBill.findFirst.mockResolvedValue({ billNumber: "VB-1" }); // live: a lines path would 409
    await service.updatePurchaseOrder("po-1", { lineNotes: [{ id: "poi-1", note: "x" }] }, "u");
    expect(prisma.vendorBill.findFirst).not.toHaveBeenCalled();
    expect(nestedUpdates()[0].data.note).toBe("x");
    expect(prisma.stockMovement.createManyAndReturn).not.toHaveBeenCalled();
  });

  it("a cost-hidden caller may save line notes", async () => {
    prisma.purchaseOrder.findUnique.mockResolvedValue(po({ status: "RECEIVED" }));
    await service.updatePurchaseOrder(
      "po-1",
      { lineNotes: [{ id: "poi-1", note: "x" }] },
      "u",
      false,
    );
    expect(nestedUpdates()[0].data.note).toBe("x");
  });

  it("an unknown line id is 400 before any write", async () => {
    prisma.purchaseOrder.findUnique.mockResolvedValue(po({ status: "DRAFT" }));
    const call = service.updatePurchaseOrder(
      "po-1",
      { lineNotes: [{ id: "poi-other", note: "x" }] },
      "u",
    );
    await expect(call).rejects.toBeInstanceOf(BadRequestException);
    await expect(call).rejects.toThrow("That line is not on this order.");
    expectNoWrite();
  });

  it("a repeated line id is 400", async () => {
    prisma.purchaseOrder.findUnique.mockResolvedValue(po({ status: "DRAFT" }));
    await expect(
      service.updatePurchaseOrder(
        "po-1",
        {
          lineNotes: [
            { id: "poi-1", note: "a" },
            { id: "poi-1", note: "b" },
          ],
        },
        "u",
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
    expectNoWrite();
  });

  it("a note on a line removed in the same save is 400, not 500", async () => {
    prisma.purchaseOrder.findUnique.mockResolvedValue(
      po({ status: "DRAFT", items: [poLine(), poLine({ id: "poi-2" })] }),
    );
    const call = service.updatePurchaseOrder(
      "po-1",
      { items: [keepLine()], lineNotes: [{ id: "poi-2", note: "x" }] },
      "u",
    );
    await expect(call).rejects.toBeInstanceOf(BadRequestException);
    await expect(call).rejects.toThrow("That line is not on this order.");
    expectNoWrite();
  });

  it("a blank note saves as null", async () => {
    prisma.purchaseOrder.findUnique.mockResolvedValue(po({ status: "DRAFT" }));
    await service.updatePurchaseOrder("po-1", { lineNotes: [{ id: "poi-1", note: "   " }] }, "u");
    expect(nestedUpdates()[0].data).toEqual({ note: null });
  });

  it("a note is trimmed", async () => {
    prisma.purchaseOrder.findUnique.mockResolvedValue(po({ status: "DRAFT" }));
    await service.updatePurchaseOrder("po-1", { lineNotes: [{ id: "poi-1", note: " hi " }] }, "u");
    expect(nestedUpdates()[0].data).toEqual({ note: "hi" });
  });

  it("a kept line whose product changes loses its note unless lineNotes sets it", async () => {
    prisma.purchaseOrder.findUnique.mockResolvedValue(
      po({ status: "DRAFT", items: [poLine({ qtyReceived: D(0), note: "old" })] }),
    );
    await service.updatePurchaseOrder("po-1", { items: [keepLine({ productId: "prod-2" })] }, "u");
    expect(nestedUpdates()[0].data.note).toBeNull();

    prisma.purchaseOrder.update.mockClear();
    await service.updatePurchaseOrder(
      "po-1",
      {
        items: [keepLine({ productId: "prod-2" })],
        lineNotes: [{ id: "poi-1", note: "fresh" }],
      },
      "u",
    );
    expect(nestedUpdates()[0].data.note).toBe("fresh");
  });

  it("a saved line edit leaves an existing note alone when lineNotes is silent", async () => {
    prisma.purchaseOrder.findUnique.mockResolvedValue(
      po({ status: "DRAFT", items: [poLine({ qtyReceived: D(0), note: "old" })] }),
    );
    await service.updatePurchaseOrder("po-1", { items: [keepLine({ unitCost: 4 })] }, "u");
    expect(nestedUpdates()[0].data).not.toHaveProperty("note");
  });

  it.each(["CLOSED", "CANCELLED"])("%s refuses line notes", async (status) => {
    prisma.purchaseOrder.findUnique.mockResolvedValue(po({ status }));
    await expect(
      service.updatePurchaseOrder("po-1", { lineNotes: [{ id: "poi-1", note: "x" }] }, "u"),
    ).rejects.toBeInstanceOf(BadRequestException);
    expectNoWrite();
  });
});
