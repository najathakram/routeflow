import { Test } from "@nestjs/testing";
import { BadRequestException, ServiceUnavailableException } from "@nestjs/common";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { InventoryService } from "./inventory.service";
import { PrismaService } from "../prisma/prisma.service";
import { createMockPrisma } from "../testing/prisma-mock";
import { StockAlertService } from "../stock-alerts/stock-alert.service";
import { wireStockHelper } from "./testing/stock-helper-mock";

/**
 * W-1477 S3a: Send reads the PO's status under its row lock (FIX 7209030264, slice 3). On master the read and the
 * write were two bare calls with no lock, so a send racing a receive or a second send decided on a stale status. The
 * supplier email calls this after a delivered send, so it is the one place the status moves to SENT.
 */
async function setup(status: string | null, sentAt: Date | null = null) {
  const prisma = createMockPrisma();
  wireStockHelper(prisma);
  const order: string[] = [];
  prisma.txExecuteRaw.mockImplementation(async (strings: TemplateStringsArray) => {
    const sql = Array.isArray(strings) ? strings.join("?") : String(strings);
    if (/"PurchaseOrder"[\s\S]*FOR UPDATE/.test(sql)) order.push("lock");
    return 0;
  });
  prisma.purchaseOrder.findUnique.mockImplementation(async () => {
    order.push("read");
    return status == null ? null : { status, sentAt };
  });
  prisma.purchaseOrder.update.mockImplementation(async (a: any) => {
    order.push("write");
    return { id: "po-1", ...a.data };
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
  return { prisma, service: mod.get(InventoryService), order };
}

describe("W-1477 S3a: sendPurchaseOrder decides under the PO row lock", () => {
  it("a DRAFT is locked, read, then written SENT with its sent date (W-1477 S2b)", async () => {
    const { prisma, service, order } = await setup("DRAFT");
    const res: any = await service.sendPurchaseOrder("po-1");
    expect(res.status).toBe("SENT");
    expect(order).toEqual(["lock", "read", "write"]);
    expect(prisma.purchaseOrder.update).toHaveBeenCalledWith({
      where: { id: "po-1" },
      data: { status: "SENT", sentAt: expect.any(Date) },
    });
  });

  it.each(["SENT", "PARTIAL", "RECEIVED", "CLOSED"])(
    "a %s PO is refused after the locked read and nothing is written",
    async (status) => {
      const { prisma, service, order } = await setup(status, new Date());
      const e = await service.sendPurchaseOrder("po-1").then(
        () => null,
        (err) => err,
      );
      expect(e).toBeInstanceOf(BadRequestException);
      expect(e.message).toBe("Only DRAFT purchase orders can be sent");
      expect(order).toEqual(["lock", "read"]);
      expect(prisma.purchaseOrder.update).not.toHaveBeenCalled();
    },
  );

  it.each(["PARTIAL", "RECEIVED"])(
    "W-3632: a draft received while its email was on the way (%s, never sent) is stamped and stays so",
    async (status) => {
      const { prisma, service } = await setup(status);
      await service.sendPurchaseOrder("po-1");
      expect(prisma.purchaseOrder.update).toHaveBeenCalledWith({
        where: { id: "po-1" },
        data: { status, sentAt: expect.any(Date) },
      });
    },
  );

  it("an unknown PO is a 404", async () => {
    const { prisma, service } = await setup(null);
    const e = await service.sendPurchaseOrder("po-x").then(
      () => null,
      (err) => err,
    );
    expect(e?.getStatus?.()).toBe(404);
    expect(prisma.purchaseOrder.update).not.toHaveBeenCalled();
  });
});

describe("W-1477 S3a (R-545): a lock wait on the send flip is retried, never a raw 500", () => {
  const lockTimeout = () => Object.assign(new Error("lock timeout"), { code: "55P03" });

  it("a lock timeout re-runs the whole flip, which then marks the PO SENT", async () => {
    const { prisma, service, order } = await setup("DRAFT");
    let attempts = 0;
    prisma.txExecuteRaw.mockImplementation(async (strings: TemplateStringsArray) => {
      const sql = Array.isArray(strings) ? strings.join("?") : String(strings);
      if (!/"PurchaseOrder"[\s\S]*FOR UPDATE/.test(sql)) return 0;
      attempts += 1;
      if (attempts === 1) throw lockTimeout();
      order.push("lock");
      return 0;
    });
    const res: any = await service.sendPurchaseOrder("po-1");
    expect(res.status).toBe("SENT");
    expect(attempts).toBe(2);
    expect(order).toEqual(["lock", "read", "write"]);
  });

  it("when every attempt times out, the caller gets the coded, retryable 503 and nothing is written", async () => {
    const { prisma, service } = await setup("DRAFT");
    prisma.txExecuteRaw.mockImplementation(async () => {
      throw lockTimeout();
    });
    const e = await service.sendPurchaseOrder("po-1").then(
      () => null,
      (err) => err,
    );
    expect(e).toBeInstanceOf(ServiceUnavailableException);
    expect(e.getResponse()).toMatchObject({ code: API_ERROR_CODES.LOCK_UNAVAILABLE });
    expect(prisma.purchaseOrder.update).not.toHaveBeenCalled();
  });
});
