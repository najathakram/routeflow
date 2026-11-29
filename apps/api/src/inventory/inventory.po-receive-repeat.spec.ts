import { Test } from "@nestjs/testing";
import { Prisma } from "@prisma/client";
import { InventoryService } from "./inventory.service";
import { PrismaService } from "../prisma/prisma.service";
import { createMockPrisma } from "../testing/prisma-mock";
import { StockAlertService } from "../stock-alerts/stock-alert.service";
import { wireStockHelper } from "./testing/stock-helper-mock";

/**
 * B1520 (SA-1324 option A), the fast twin of b1520-po-receive-repeat.db.spec.ts: a receive whose entries
 * name one PO line twice used to post stock once per entry while qtyReceived was overwritten from the
 * pre-loop read (stock +16 for 8 recorded). The resolve pass refuses it before any write, and the line's
 * qtyReceived is an increment, never a value derived from the earlier read.
 */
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

async function receive(lines: any[], entries: any[]) {
  const prisma = createMockPrisma();
  wireStockHelper(prisma);
  const po = {
    id: "po-1",
    poNumber: "PO-2026-0007",
    supplierId: "sup-1",
    status: "SENT",
    items: lines,
  };
  prisma.purchaseOrder.findUnique.mockResolvedValue(po);
  prisma.purchaseOrder.update.mockResolvedValue({ id: "po-1", status: "PARTIAL" });
  prisma.purchaseOrderItem.update.mockResolvedValue({});
  prisma.product.findUnique.mockImplementation(async (a: any) => ({
    id: a.where.id,
    name: a.where.id === "prod-q" ? "Lemonade" : "Soda",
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
  const e: any = await service.receivePurchaseOrder("po-1", { items: entries } as any, "u1").then(
    () => null,
    (x) => x,
  );
  return {
    status: e?.getStatus?.(),
    code: e?.getResponse?.()?.code,
    message: String(e?.getResponse?.()?.message ?? e?.message ?? ""),
    lots: prisma.stockLot.create.mock.calls.length,
    itemUpdates: prisma.purchaseOrderItem.update.mock.calls.map((c: any) => c[0]),
    productUpdates: prisma.product.update.mock.calls.length,
  };
}

const zeroWrites = { lots: 0, itemUpdates: [], productUpdates: 0 };

describe("receivePurchaseOrder: one PO line named twice (B1520)", () => {
  it("REG-B1520: the same line id twice is a 400 naming the product and the PO, and writes nothing", async () => {
    const r = await receive(
      [line("poi-a", "prod-p")],
      [
        { itemId: "poi-a", receivedQty: 8 },
        { itemId: "poi-a", receivedQty: 8 },
      ],
    );
    expect(r).toMatchObject({ status: 400, code: "DUPLICATE_LINE_ID", ...zeroWrites });
    expect(r.message).toContain('"Soda"');
    expect(r.message).toContain("PO-2026-0007");
  });

  it("REG-B1520: a line id then the same line's productId is the same 400 and writes nothing", async () => {
    const r = await receive(
      [line("poi-a", "prod-p"), line("poi-b", "prod-q")],
      [
        { itemId: "poi-a", receivedQty: 4 },
        { productId: "prod-p", receivedQty: 4 },
      ],
    );
    expect(r).toMatchObject({ status: 400, code: "DUPLICATE_LINE_ID", ...zeroWrites });
  });

  it("REG-B1520: a productId alone on a PO with two lines of it is a 400 asking which line", async () => {
    const r = await receive(
      [line("poi-a", "prod-p"), line("poi-a2", "prod-p")],
      [{ productId: "prod-p", receivedQty: 3 }],
    );
    expect(r).toMatchObject({ status: 400, ...zeroWrites });
    expect(r.message).toContain('"Soda"');
    expect(r.message).toContain("more than one line");
  });

  it("a line id and another line's productId is a 400 and writes nothing", async () => {
    const r = await receive(
      [line("poi-a", "prod-p"), line("poi-b", "prod-q")],
      [{ itemId: "poi-a", productId: "prod-q", receivedQty: 3 }],
    );
    expect(r).toMatchObject({ status: 400, ...zeroWrites });
    expect(r.message).toContain("PO-2026-0007");
  });

  it("REG-B1520: qtyReceived is written as a Decimal increment of the received pieces", async () => {
    const r = await receive(
      [line("poi-a", "prod-p"), line("poi-b", "prod-q")],
      [
        { itemId: "poi-a", receivedQty: 4 },
        { itemId: "poi-b", receivedQty: 2 },
      ],
    );
    expect(r.status).toBeUndefined();
    expect(r.lots).toBe(2);
    const writes = r.itemUpdates.map((u: any) => ({
      id: u.where.id,
      keys: Object.keys(u.data),
      increment: Prisma.Decimal.isDecimal(u.data.qtyReceived?.increment)
        ? u.data.qtyReceived.increment.toString()
        : u.data.qtyReceived,
    }));
    expect(writes).toEqual([
      { id: "poi-a", keys: ["qtyReceived"], increment: "4" },
      { id: "poi-b", keys: ["qtyReceived"], increment: "2" },
    ]);
  });
});
