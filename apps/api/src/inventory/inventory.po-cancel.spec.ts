// B1549: record when (and for which family) the advisory lock is taken; the lock itself is the DB spec's job.
let mockOnLock: ((family: string) => void) | null = null;
jest.mock("../common/db-locks", () => ({
  ...jest.requireActual("../common/db-locks"),
  withAdvisoryLock: async (opts: { family: string }, fn: () => Promise<unknown>) => {
    mockOnLock?.(opts.family);
    return { acquired: true, value: await fn() };
  },
}));

import { Test } from "@nestjs/testing";
import { BadRequestException } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { InventoryService } from "./inventory.service";
import { PrismaService } from "../prisma/prisma.service";
import { createMockPrisma } from "../testing/prisma-mock";
import { StockAlertService } from "../stock-alerts/stock-alert.service";
import { wireStockHelper } from "./testing/stock-helper-mock";

/**
 * W-1477 S2b (row 11): a PO can be cancelled, and every transition says when it happened.
 *  - Cancel is allowed from DRAFT or SENT only while nothing has been received and no live supplier bill
 *    is linked. It runs under the PO row lock and stamps `cancelledAt`.
 *  - A CANCELLED PO refuses receive, edit, send and close (400). Send stamps `sentAt`, close `closedAt`.
 * On master there is no CANCELLED status and no cancel method.
 */
const D = (n: number | string) => new Prisma.Decimal(n);

async function setup(status: string, received = 0) {
  const prisma = createMockPrisma();
  wireStockHelper(prisma);
  const order: string[] = [];
  prisma.txExecuteRaw.mockImplementation(async (strings: TemplateStringsArray) => {
    const sql = Array.isArray(strings) ? strings.join("?") : String(strings);
    if (/"PurchaseOrder"[\s\S]*FOR UPDATE/.test(sql)) order.push("lock");
    return 0;
  });
  const po = {
    id: "po-1",
    poNumber: "PO-2026-0007",
    supplierId: "sup-1",
    status,
    items: [
      {
        id: "poi-a",
        productId: "prod-p",
        qtyOrdered: D(10),
        qtyReceived: D(received),
        unitCost: D(2),
        packSize: null,
        unitLabel: null,
      },
    ],
  };
  prisma.purchaseOrder.findUnique.mockImplementation(async () => {
    order.push("read");
    return po;
  });
  prisma.purchaseOrder.update.mockImplementation(async (a: any) => {
    order.push("write");
    return { id: "po-1", ...a.data };
  });
  prisma.vendorBill.findFirst.mockResolvedValue(null);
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

describe("W-1477 S2b: cancelPurchaseOrder", () => {
  it.each(["DRAFT", "SENT"])(
    "a %s PO with nothing received cancels under the row lock and stamps cancelledAt",
    async (status) => {
      const { prisma, service, order } = await setup(status);
      const r = await outcome(service.cancelPurchaseOrder("po-1"));
      expect(r.error).toBeNull();
      expect(r.value.status).toBe("CANCELLED");
      expect(r.value.cancelledAt).toBeInstanceOf(Date);
      expect(order).toEqual(["lock", "read", "write"]);
      expect(prisma.vendorBill.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { purchaseOrderId: "po-1", status: { not: "VOID" } },
        }),
      );
    },
  );

  it("B1549: cancel takes po-send before the PO row lock", async () => {
    const { service, order } = await setup("DRAFT");
    mockOnLock = (family) => order.push(`advisory:${family}`);
    try {
      const r = await outcome(service.cancelPurchaseOrder("po-1"));
      expect(r.error).toBeNull();
    } finally {
      mockOnLock = null;
    }
    expect(order).toEqual(["advisory:po-send", "lock", "read", "write"]);
  });

  it.each([
    ["SENT", false, true],
    ["DRAFT", true, true],
    ["DRAFT", false, false],
  ])(
    "B1549: a %s PO (delivered PO email on file: %s) reports supplierEmailed %s",
    async (status, delivered, expected) => {
      const { prisma, service } = await setup(status);
      prisma.emailDelivery.findFirst.mockResolvedValue(delivered ? { id: "ed-1" } : null);
      const r = await outcome(service.cancelPurchaseOrder("po-1"));
      expect(r.error).toBeNull();
      expect(r.value.supplierEmailed).toBe(expected);
      expect(r.value.status).toBe("CANCELLED");
    },
  );

  it.each([
    [
      "PARTIAL",
      4,
      "Only a draft or sent purchase order with nothing received can be cancelled. Close it instead.",
    ],
    [
      "RECEIVED",
      10,
      "Only a draft or sent purchase order with nothing received can be cancelled. Close it instead.",
    ],
    [
      "CLOSED",
      0,
      "Only a draft or sent purchase order with nothing received can be cancelled. Close it instead.",
    ],
    [
      "SENT",
      3,
      "Only a draft or sent purchase order with nothing received can be cancelled. Close it instead.",
    ],
    ["CANCELLED", 0, "This purchase order is already cancelled."],
  ])(
    "a %s PO with %s received is refused with 400 and nothing is written",
    async (status, received, msg) => {
      const { prisma, service } = await setup(status as string, received as number);
      const r = await outcome(service.cancelPurchaseOrder("po-1"));
      expect({
        refused400: r.error instanceof BadRequestException,
        writes: prisma.purchaseOrder.update.mock.calls.length,
      }).toEqual({ refused400: true, writes: 0 });
      expect(r.error.message).toBe(msg);
    },
  );

  it("a SENT PO with a live supplier bill is refused and names the bill", async () => {
    const { prisma, service } = await setup("SENT");
    prisma.vendorBill.findFirst.mockResolvedValue({ billNumber: "VB-ACME-0003" });
    const r = await outcome(service.cancelPurchaseOrder("po-1"));
    expect(r.error).toBeInstanceOf(BadRequestException);
    expect(r.error.message).toBe(
      "Supplier bill VB-ACME-0003 is linked to this purchase order. Void the bill first.",
    );
    expect(prisma.purchaseOrder.update).not.toHaveBeenCalled();
  });

  it("an unknown PO is a 404 and writes nothing", async () => {
    const { prisma, service } = await setup("SENT");
    prisma.purchaseOrder.findUnique.mockResolvedValue(null);
    const r = await outcome(service.cancelPurchaseOrder("po-x"));
    expect(r.error?.getStatus?.()).toBe(404);
    expect(prisma.purchaseOrder.update).not.toHaveBeenCalled();
  });
});

describe("W-1477 S2b: a CANCELLED PO refuses every other transition", () => {
  it("receive is refused with 400 and posts no stock", async () => {
    const { prisma, service } = await setup("CANCELLED");
    const r = await outcome(
      service.receivePurchaseOrder("po-1", { items: [{ itemId: "poi-a", receivedQty: 4 }] }, "u1"),
    );
    expect(r.error).toBeInstanceOf(BadRequestException);
    expect(r.error.message).toBe(
      "This purchase order was cancelled; nothing can be received against it.",
    );
    expect(prisma.stockMovement.create).not.toHaveBeenCalled();
    expect(prisma.purchaseOrderItem.update).not.toHaveBeenCalled();
  });

  it("edit is refused with 400", async () => {
    const { prisma, service } = await setup("CANCELLED");
    const r = await outcome(service.updatePurchaseOrder("po-1", { notes: "x" } as any, "u1"));
    expect(r.error).toBeInstanceOf(BadRequestException);
    expect(r.error.message).toBe("Cannot edit a cancelled purchase order");
    expect(prisma.purchaseOrder.update).not.toHaveBeenCalled();
  });

  it("close is refused with 400", async () => {
    const { prisma, service } = await setup("CANCELLED");
    const r = await outcome(service.closePurchaseOrder("po-1"));
    expect(r.error).toBeInstanceOf(BadRequestException);
    expect(r.error.message).toBe("This purchase order was cancelled; it cannot be closed.");
    expect(prisma.purchaseOrder.update).not.toHaveBeenCalled();
  });

  it("send is refused with 400", async () => {
    const { prisma, service } = await setup("CANCELLED");
    const r = await outcome(service.sendPurchaseOrder("po-1"));
    expect(r.error).toBeInstanceOf(BadRequestException);
    expect(prisma.purchaseOrder.update).not.toHaveBeenCalled();
  });
});

describe("W-1477 S2b: send stamps sentAt", () => {
  it("a DRAFT send writes SENT with sentAt", async () => {
    const { prisma, service } = await setup("DRAFT");
    await service.sendPurchaseOrder("po-1");
    expect(prisma.purchaseOrder.update).toHaveBeenCalledWith({
      where: { id: "po-1" },
      data: { status: "SENT", sentAt: expect.any(Date) },
    });
  });
});

/**
 * R-513 MEDIUM-1: on the S2b head send read the PO with no lock and wrote SENT by id, so a cancel that committed
 * between that read and the write was overwritten. The mock plays the race: one PO row, and the cancel commits right
 * after the first read of it (old code) or while send waits on the row lock (fixed code). Either way send must see
 * CANCELLED, refuse, and write nothing.
 */
describe("W-1477 S2b: send never overwrites a concurrent cancel (R-513 MEDIUM-1)", () => {
  it("a cancel that commits between send's read and its write: send is refused and the PO stays CANCELLED", async () => {
    const { prisma, service, order } = await setup("DRAFT");
    const row = { id: "po-1", status: "DRAFT" };
    const cancelCommits = () => {
      if (row.status === "DRAFT") {
        row.status = "CANCELLED";
        order.push("cancel-commits");
      }
    };
    prisma.txExecuteRaw.mockImplementation(async (strings: TemplateStringsArray) => {
      const sql = Array.isArray(strings) ? strings.join("?") : String(strings);
      if (/"PurchaseOrder"[\s\S]*FOR UPDATE/.test(sql)) {
        // The cancel holds the row; send's lock is granted once it commits.
        cancelCommits();
        order.push("lock");
      }
      return 0;
    });
    prisma.purchaseOrder.findUnique.mockImplementation(async () => {
      const seen = { ...row };
      order.push(`read:${seen.status}`);
      cancelCommits(); // with no lock held, nothing stops the cancel landing right after this read
      return seen;
    });
    prisma.purchaseOrder.update.mockImplementation(async (a: any) => {
      order.push("write");
      Object.assign(row, a.data);
      return { ...row };
    });

    const r = await outcome(service.sendPurchaseOrder("po-1"));
    expect(r.error).toBeInstanceOf(BadRequestException);
    expect(r.error.message).toBe("Only DRAFT purchase orders can be sent");
    expect(prisma.purchaseOrder.update).not.toHaveBeenCalled();
    expect(row.status).toBe("CANCELLED");
    expect(order).toEqual(["cancel-commits", "lock", "read:CANCELLED"]);
  });
});
