import { Test } from "@nestjs/testing";
import { InventoryService } from "./inventory.service";
import { PrismaService } from "../prisma/prisma.service";
import { createMockPrisma } from "../testing/prisma-mock";
import { StockAlertService } from "../stock-alerts/stock-alert.service";
import { wireStockHelper } from "./testing/stock-helper-mock";

/**
 * W-1477 S3b: the PO list row offers Send to supplier, which needs the supplier's address to fill the send dialog (and
 * to say why it cannot send when there is none). The detail read already returns the whole supplier; the list read
 * named only id and name.
 */
describe("W-1477 S3b: listPurchaseOrders returns the supplier's email", () => {
  it("selects id, name and email of the supplier", async () => {
    const prisma = createMockPrisma();
    wireStockHelper(prisma);
    prisma.purchaseOrder.findMany.mockResolvedValue([]);
    prisma.purchaseOrder.count.mockResolvedValue(0);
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
    await mod.get(InventoryService).listPurchaseOrders({});
    expect(prisma.purchaseOrder.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        include: expect.objectContaining({
          supplier: { select: { id: true, name: true, email: true } },
        }),
      }),
    );
  });
});
