// The po-send advisory lock is the DB spec's job; here it only runs the callback.
jest.mock("../common/db-locks", () => ({
  ...jest.requireActual("../common/db-locks"),
  withAdvisoryLock: async (_opts: unknown, fn: () => Promise<unknown>) => ({
    acquired: true,
    value: await fn(),
  }),
}));

import { Test } from "@nestjs/testing";
import { Prisma } from "@prisma/client";
import { InventoryService } from "./inventory.service";
import { PrismaService } from "../prisma/prisma.service";
import { createMockPrisma } from "../testing/prisma-mock";
import { StockAlertService } from "../stock-alerts/stock-alert.service";
import { wireStockHelper } from "./testing/stock-helper-mock";

/**
 * W-2427: cancelling a purchase order retries a lock wait that gave up (55P03), like send, receive and edit do:
 * 3 attempts in all, through retryStockTx, inside the po-send lock. When every attempt fails the caller gets the coded
 * 503 with the plain sentence. A refusal (400) runs once. The sentence is typed out in full on purpose.
 */
const SENTENCE =
  "Someone else is updating this purchase order. Nothing was saved. Try again in a moment.";
const D = (n: number) => new Prisma.Decimal(n);
const lockTimeout = () => Object.assign(new Error("lock timeout"), { code: "55P03" });

async function setup(status = "SENT") {
  const prisma = createMockPrisma();
  wireStockHelper(prisma);
  const state = { lockAttempts: 0, failLocks: 0 };
  prisma.txExecuteRaw.mockImplementation(async (strings: TemplateStringsArray) => {
    const sql = Array.isArray(strings) ? strings.join("?") : String(strings);
    if (/"PurchaseOrder"[\s\S]*FOR UPDATE/.test(sql)) {
      state.lockAttempts += 1;
      if (state.lockAttempts <= state.failLocks) throw lockTimeout();
    }
    return 0;
  });
  prisma.purchaseOrder.findUnique.mockResolvedValue({
    id: "po-1",
    status,
    items: [{ qtyReceived: D(0) }],
  });
  prisma.purchaseOrder.update.mockImplementation(async (a: any) => ({ id: "po-1", ...a.data }));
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
  return { prisma, service: mod.get(InventoryService), state };
}

const outcome = (p: Promise<any>) =>
  p.then(
    (value) => ({ value, error: null as any }),
    (error) => ({ value: null, error }),
  );

describe("W-2427: cancelPurchaseOrder retries a busy purchase order row", () => {
  it("a lock timeout on attempt 1 is retried: 2 attempts, one write, the PO is CANCELLED", async () => {
    const { prisma, service, state } = await setup();
    state.failLocks = 1;
    const r = await outcome(service.cancelPurchaseOrder("po-1"));
    expect(r.error).toBeNull();
    expect(r.value.status).toBe("CANCELLED");
    expect(state.lockAttempts).toBe(2);
    expect(prisma.purchaseOrder.update).toHaveBeenCalledTimes(1);
  });

  it("when every attempt times out: 3 attempts, the coded 503 with the plain sentence, nothing written", async () => {
    const { prisma, service, state } = await setup();
    state.failLocks = 99;
    const r = await outcome(service.cancelPurchaseOrder("po-1"));
    expect(state.lockAttempts).toBe(3);
    expect(r.error?.getStatus?.()).toBe(503);
    expect(r.error?.getResponse?.()).toMatchObject({ code: "LOCK_UNAVAILABLE", message: SENTENCE });
    expect(prisma.purchaseOrder.update).not.toHaveBeenCalled();
  });

  it("an already-cancelled PO is a 400 that runs once", async () => {
    const { prisma, service, state } = await setup("CANCELLED");
    const r = await outcome(service.cancelPurchaseOrder("po-1"));
    expect(r.error?.getStatus?.()).toBe(400);
    expect(state.lockAttempts).toBe(1);
    expect(prisma.purchaseOrder.update).not.toHaveBeenCalled();
  });

  it("a closed PO is a 400 that runs once", async () => {
    const { prisma, service, state } = await setup("CLOSED");
    const r = await outcome(service.cancelPurchaseOrder("po-1"));
    expect(r.error?.getStatus?.()).toBe(400);
    expect(state.lockAttempts).toBe(1);
    expect(prisma.purchaseOrder.update).not.toHaveBeenCalled();
  });
});
