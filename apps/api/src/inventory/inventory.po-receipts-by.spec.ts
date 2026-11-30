import { Test, TestingModule } from "@nestjs/testing";
import { MovementType } from "@prisma/client";
import { InventoryService } from "./inventory.service";
import { PrismaService } from "../prisma/prisma.service";
import { createMockPrisma } from "../testing/prisma-mock";
import { StockAlertService } from "../stock-alerts/stock-alert.service";

// W-1477 S2a (row 11, receipt records): each receipt on the PO detail says who received it. The receive
// already stamps the user on every stock movement it posts (`performedById`); the read now returns it.
describe("InventoryService.getPurchaseOrder — receipts say who received them (W-1477 S2a)", () => {
  let service: InventoryService;
  let prisma: ReturnType<typeof createMockPrisma>;

  const po = {
    id: "po-1",
    poNumber: "PO-2026-0007",
    supplierId: "sup-1",
    createdAt: new Date("2026-11-01T00:00:00.000Z"),
    items: [
      {
        id: "i1",
        productId: "p1",
        qtyReceived: 25,
        qtyOrdered: 40,
        product: { id: "p1", name: "Widget", unit: "pc", unitsPerBox: null, parent: null },
      },
    ],
  };
  const movement = (
    id: string,
    quantity: number,
    performedBy: unknown,
    notes: string | null = null,
  ) => ({
    id,
    type: MovementType.PURCHASE,
    productId: "p1",
    supplierId: "sup-1",
    reference: "PO-2026-0007",
    quantity,
    unitCost: 6,
    notes,
    createdAt: new Date("2026-11-02T10:00:00.000Z"),
    effectiveAt: new Date("2026-11-02T10:00:00.000Z"),
    performedById: (performedBy as { id?: string } | null)?.id ?? null,
    performedBy,
  });

  beforeEach(async () => {
    prisma = createMockPrisma();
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
    prisma.purchaseOrder.findUnique.mockResolvedValue(po);
  });

  it("returns the receiver on each receipt, and null when the movement has no user", async () => {
    prisma.stockMovement.findMany.mockResolvedValue([
      movement("m2", 20, { id: "u1", username: "acme-receiver" }),
      movement("m1", 5, null),
    ]);
    const res: any = await service.getPurchaseOrder("po-1");
    expect(res.receipts.map((r: any) => [r.id, r.quantity, r.receivedBy])).toEqual([
      ["m2", 20, { id: "u1", username: "acme-receiver" }],
      ["m1", 5, null],
    ]);
  });

  it("reads the user in the same movements query, never the password or email", async () => {
    prisma.stockMovement.findMany.mockResolvedValue([]);
    await service.getPurchaseOrder("po-1");
    const args = prisma.stockMovement.findMany.mock.calls[0][0] as any;
    expect(args.include).toEqual({ performedBy: { select: { id: true, username: true } } });
    expect(args.where.reference).toBe("PO-2026-0007");
  });
});
