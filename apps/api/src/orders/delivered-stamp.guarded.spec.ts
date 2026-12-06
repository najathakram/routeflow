import { OrderStatus } from "@prisma/client";
import { markSaleDelivered } from "./delivered-stamp";

/**
 * IF-1S.7 7b fix 2: the invoice-first finalize delivers with a compare-and-set on the status it expects (PENDING, after its
 * promote), so a cancel that lands between the promote and the deliver is never written over with DELIVERED. No database:
 * the real race is invoice-first-sale.db.spec.ts. The counter sale (no expected status) keeps its plain write.
 */
function fake(count: number) {
  const tx = {
    order: {
      update: jest.fn(async () => ({})),
      updateMany: jest.fn(async () => ({ count })),
      findFirst: jest.fn(async () => null), // the stamp finds nothing to do
    },
  };
  const prisma = { tenantTransaction: jest.fn(async (fn: (t: unknown) => unknown) => fn(tx)) };
  return { tx, prisma };
}
const at = new Date("2026-12-06T10:00:00Z");

describe("markSaleDelivered with an expected status", () => {
  it("writes DELIVERED only where the order is still in that status (one guarded updateMany)", async () => {
    const { tx, prisma } = fake(1);
    await markSaleDelivered(prisma as never, "o1", at, OrderStatus.PENDING);
    expect(tx.order.updateMany).toHaveBeenCalledWith({
      where: { id: "o1", status: OrderStatus.PENDING },
      data: { status: OrderStatus.DELIVERED, deliveredAt: at },
    });
    expect(tx.order.update).not.toHaveBeenCalled();
  });

  it("a cancel that landed first (count 0) is a 409 and the order is not written over", async () => {
    const { tx, prisma } = fake(0);
    await expect(
      markSaleDelivered(prisma as never, "o1", at, OrderStatus.PENDING),
    ).rejects.toMatchObject({ status: 409, response: { code: "COUNTER_SALE_ORDER_CHANGED" } });
    expect(tx.order.update).not.toHaveBeenCalled();
    expect(tx.order.findFirst).not.toHaveBeenCalled(); // no delivered stamp for an order that was not delivered
  });

  it("without an expected status (the counter sale) the write is the plain update, as before", async () => {
    const { tx, prisma } = fake(0);
    await markSaleDelivered(prisma as never, "o1", at);
    expect(tx.order.update).toHaveBeenCalledTimes(1);
    expect(tx.order.updateMany).not.toHaveBeenCalled();
  });
});
