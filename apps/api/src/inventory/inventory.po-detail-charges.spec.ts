import { Test, TestingModule } from "@nestjs/testing";
import { InventoryService } from "./inventory.service";
import { PrismaService } from "../prisma/prisma.service";
import { createMockPrisma } from "../testing/prisma-mock";
import { StockAlertService } from "../stock-alerts/stock-alert.service";

// W-1482 E0: the PO read carries the live ESTIMATE charges so the receive page can list and void them.
describe("InventoryService.getPurchaseOrder: expected charges (W-1482 E0)", () => {
  let service: InventoryService;
  let prisma: ReturnType<typeof createMockPrisma>;

  const row = {
    id: "c1",
    poId: "po-1",
    tenantId: "test-tenant",
    kind: "ESTIMATE",
    basis: "VALUE",
    label: "Freight",
    amount: "12.50",
    taxAmount: "0.00",
    effectiveAt: new Date("2026-12-01T00:00:00.000Z"),
    createdAt: new Date("2026-12-01T00:00:00.000Z"),
    voidedAt: null,
  };
  const po = (charges: unknown[]) => ({
    id: "po-1",
    poNumber: "PO-1",
    supplierId: "sup-1",
    createdAt: new Date("2026-08-01T00:00:00.000Z"),
    items: [],
    charges,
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
    prisma.stockMovement.findMany.mockResolvedValue([]);
  });

  it("returns charges as ChargeRow numbers and ISO dates, without tenantId or kind noise", async () => {
    prisma.purchaseOrder.findUnique.mockResolvedValue(po([row]));
    const res: any = await service.getPurchaseOrder("po-1");
    expect(res.charges).toEqual([
      {
        id: "c1",
        poId: "po-1",
        kind: "ESTIMATE",
        vendorBillId: null,
        vendorBillNumber: null,
        basis: "VALUE",
        label: "Freight",
        amount: 12.5,
        taxAmount: 0,
        effectiveAt: "2026-12-01T00:00:00.000Z",
        createdAt: "2026-12-01T00:00:00.000Z",
        voidedAt: null,
      },
    ]);
  });

  it("W-1483 B2: a posted and a part-posted charge carry their post times; an unposted one carries neither", async () => {
    const at = new Date("2026-12-02T08:00:00.000Z");
    prisma.purchaseOrder.findUnique.mockResolvedValue(
      po([
        { ...row, id: "c-unposted" },
        { ...row, id: "c-part", postRequestedAt: at, postedAt: null },
        { ...row, id: "c-posted", postRequestedAt: at, postedAt: at },
      ]),
    );
    const res: any = await service.getPurchaseOrder("po-1");
    const by = (id: string) => res.charges.find((c: any) => c.id === id);
    expect(by("c-unposted")).not.toHaveProperty("postedAt");
    expect(by("c-part").postRequestedAt).toBe(at.toISOString());
    expect(by("c-part")).not.toHaveProperty("postedAt");
    expect(by("c-posted").postedAt).toBe(at.toISOString());
  });

  it("W-1483 B1: an ACTUAL charge comes back with its kind, bill id and bill number", async () => {
    prisma.purchaseOrder.findUnique.mockResolvedValue(
      po([
        row,
        {
          ...row,
          id: "c2",
          kind: "ACTUAL",
          vendorBillId: "bill-1",
          vendorBill: { billNumber: "FRT-1" },
          amount: "120.00",
        },
      ]),
    );
    const res: any = await service.getPurchaseOrder("po-1");
    expect(
      res.charges.map((c: any) => [c.kind, c.vendorBillId, c.vendorBillNumber, c.amount]),
    ).toEqual([
      ["ESTIMATE", null, null, 12.5],
      ["ACTUAL", "bill-1", "FRT-1", 120],
    ]);
  });

  it("asks for this tenant's live charges of both kinds (not voided, neither half of a reversal), with the bill number", async () => {
    prisma.purchaseOrder.findUnique.mockResolvedValue(po([]));
    await service.getPurchaseOrder("po-1");
    const inc = (prisma.purchaseOrder.findUnique.mock.calls[0][0] as any).include.charges;
    expect(inc.include).toEqual({ vendorBill: { select: { billNumber: true } } });
    expect(inc.where).toEqual({
      tenantId: "test-tenant",
      voidedAt: null,
      reversedBy: null,
      reversesChargeId: null,
    });
    expect(inc.orderBy).toEqual([{ createdAt: "asc" }, { id: "asc" }]);
  });
});
