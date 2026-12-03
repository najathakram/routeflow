import { Test } from "@nestjs/testing";
import { BadRequestException } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { InventoryService } from "./inventory.service";
import { PrismaService } from "../prisma/prisma.service";
import { createMockPrisma } from "../testing/prisma-mock";
import { StockAlertService } from "../stock-alerts/stock-alert.service";
import { wireStockHelper } from "./testing/stock-helper-mock";

/**
 * W-1477 S1 (row 11): the server owns the PO state rules the screens already show.
 *  (a) Close is allowed only from SENT, PARTIAL or RECEIVED, under the PO row lock. A DRAFT close and a repeat
 *      close on CLOSED are a 400 and write nothing. On master closePurchaseOrder was a bare update: both wrote CLOSED.
 *  (b) Receive refuses a DRAFT (send it first). On master it fell through to the stock write.
 * Evidence on the board: comment 7208950160 (both CONFIRMED on master 69eb2e934b, HTTP 201 + DB status CLOSED).
 */
const D = (n: number | string) => new Prisma.Decimal(n);

async function setup(status: string) {
  const prisma = createMockPrisma();
  wireStockHelper(prisma);
  const order: string[] = [];
  // Only the PO row lock counts (setStockLockTimeout is a raw call too).
  prisma.txExecuteRaw.mockImplementation(async (strings: TemplateStringsArray) => {
    const sql = Array.isArray(strings) ? strings.join("?") : String(strings);
    if (/"PurchaseOrder"[\s\S]*FOR UPDATE/.test(sql)) order.push("lock");
    return 0;
  });
  prisma.purchaseOrder.findUnique.mockImplementation(async () => {
    order.push("read");
    return {
      id: "po-1",
      poNumber: "PO-2026-0007",
      supplierId: "sup-1",
      status,
      items: [
        {
          id: "poi-a",
          productId: "prod-p",
          qtyOrdered: D(10),
          qtyReceived: D(0),
          unitCost: D(2),
          packSize: null,
          unitLabel: null,
        },
      ],
    };
  });
  prisma.purchaseOrder.update.mockImplementation(async (a: any) => {
    order.push("write");
    return { id: "po-1", status: a.data.status };
  });
  prisma.purchaseOrderItem.update.mockResolvedValue({});
  prisma.product.findUnique.mockResolvedValue({
    id: "prod-p",
    name: "Soda",
    currentStock: D(0),
    averageCost: null,
    costingMethod: "AVCO",
    unitsPerBox: null,
  });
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
  return { prisma, service, order };
}

const outcome = async (p: Promise<unknown>) =>
  p.then(
    (v) => ({ ok: true as const, value: v as any, error: null }),
    (e) => ({ ok: false as const, value: null, error: e }),
  );

describe("W-1477 S1 (a): closePurchaseOrder status guard", () => {
  it.each(["SENT", "PARTIAL", "RECEIVED"])(
    "a %s PO closes, and the status is read under the PO row lock",
    async (status) => {
      const { prisma, service, order } = await setup(status);
      const r = await outcome(service.closePurchaseOrder("po-1"));
      expect(r.ok).toBe(true);
      expect(r.value.status).toBe("CLOSED");
      expect(order).toEqual(["lock", "read", "write"]);
      expect(prisma.purchaseOrder.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: "po-1" },
          data: { status: "CLOSED", closedAt: expect.any(Date) },
        }),
      );
    },
  );

  it("a DRAFT PO is refused with 400 and is not written CLOSED", async () => {
    const { prisma, service } = await setup("DRAFT");
    const r = await outcome(service.closePurchaseOrder("po-1"));
    expect({
      refused400: r.error instanceof BadRequestException,
      closedWrites: prisma.purchaseOrder.update.mock.calls.length,
    }).toEqual({
      refused400: true,
      closedWrites: 0,
    });
    expect(r.error.message).toBe("Send the purchase order before closing it.");
  });

  it("an already CLOSED PO is refused with 400 on a repeat close and is not written again", async () => {
    const { prisma, service } = await setup("CLOSED");
    const r = await outcome(service.closePurchaseOrder("po-1"));
    expect({
      refused400: r.error instanceof BadRequestException,
      closedWrites: prisma.purchaseOrder.update.mock.calls.length,
    }).toEqual({
      refused400: true,
      closedWrites: 0,
    });
    expect(r.error.message).toBe("This purchase order is already closed.");
  });

  it("an unknown PO is a 404 and writes nothing", async () => {
    const { prisma, service } = await setup("SENT");
    prisma.purchaseOrder.findUnique.mockResolvedValue(null);
    const r = await outcome(service.closePurchaseOrder("po-x"));
    expect(r.error?.getStatus?.()).toBe(404);
    expect(prisma.purchaseOrder.update).not.toHaveBeenCalled();
  });
});

describe("W-1477 S1 (b): receivePurchaseOrder refuses a DRAFT", () => {
  it("a DRAFT PO is refused with 400, no stock movement, no line update, no status write", async () => {
    const { prisma, service } = await setup("DRAFT");
    const r = await outcome(
      service.receivePurchaseOrder("po-1", { items: [{ itemId: "poi-a", receivedQty: 4 }] }, "u1"),
    );
    expect({
      refused400: r.error instanceof BadRequestException,
      itemUpdates: prisma.purchaseOrderItem.update.mock.calls.length,
      movements: prisma.stockMovement.create.mock.calls.length,
      productWrites: prisma.product.update.mock.calls.length,
      poStatus: prisma.purchaseOrder.update.mock.calls[0]?.[0]?.data?.status ?? null,
    }).toEqual({
      refused400: true,
      itemUpdates: 0,
      movements: 0,
      productWrites: 0,
      poStatus: null,
    });
    expect(r.error.message).toBe("Send the purchase order before receiving against it.");
  });

  it("a SENT PO still receives (the guard is DRAFT only)", async () => {
    const { prisma, service } = await setup("SENT");
    const r = await outcome(
      service.receivePurchaseOrder("po-1", { items: [{ itemId: "poi-a", receivedQty: 4 }] }, "u1"),
    );
    expect(r.error).toBeNull();
    expect(prisma.purchaseOrderItem.update).toHaveBeenCalled();
  });
});
