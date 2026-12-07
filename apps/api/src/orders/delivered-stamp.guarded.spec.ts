import { OrderStatus } from "@prisma/client";
import { markSaleDelivered } from "./delivered-stamp";

/**
 * IF-1S.7 7b fix 2: the invoice-first finalize delivers with a compare-and-set on the status it expects (PENDING, after its
 * promote), so a cancel that lands between the promote and the deliver is never written over with DELIVERED. No database:
 * the real race is invoice-first-sale.db.spec.ts. The counter sale (no expected status) keeps its plain write.
 */
function fake(matches: boolean) {
  const tx = {
    order: {
      // the guarded write is Prisma's update with the status in its where: no row matching is P2025 (B1095)
      update: jest.fn(async ({ where }: { where: { status?: OrderStatus } }) => {
        if (where.status !== undefined && !matches)
          throw Object.assign(new Error("Record to update not found."), { code: "P2025" });
        return {};
      }),
      updateMany: jest.fn(async () => ({ count: 0 })),
      findFirst: jest.fn(async () => null), // the stamp finds nothing to do
    },
  };
  const prisma = { tenantTransaction: jest.fn(async (fn: (t: unknown) => unknown) => fn(tx)) };
  return { tx, prisma };
}
const at = new Date("2026-12-06T10:00:00Z");

describe("markSaleDelivered with an expected status", () => {
  it("writes DELIVERED only where the order is still in that status (the one status write, guarded)", async () => {
    const { tx, prisma } = fake(true);
    await markSaleDelivered(prisma as never, "o1", at, OrderStatus.PENDING);
    expect(tx.order.update).toHaveBeenCalledTimes(1);
    expect(tx.order.update).toHaveBeenCalledWith({
      where: { id: "o1", status: OrderStatus.PENDING },
      data: { status: OrderStatus.DELIVERED, deliveredAt: at },
    });
    expect(tx.order.updateMany).not.toHaveBeenCalled();
  });

  it("a cancel that landed first (count 0) is a 409 and the order is not written over", async () => {
    const { tx, prisma } = fake(false);
    await expect(
      markSaleDelivered(prisma as never, "o1", at, OrderStatus.PENDING),
    ).rejects.toMatchObject({ status: 409, response: { code: "COUNTER_SALE_ORDER_CHANGED" } });
    expect(tx.order.update).toHaveBeenCalledTimes(1); // the one guarded write, refused
    expect(tx.order.findFirst).not.toHaveBeenCalled(); // no delivered stamp for an order that was not delivered
  });

  it("without an expected status (the counter sale) the write is the plain update by id, as before", async () => {
    const { tx, prisma } = fake(false);
    await markSaleDelivered(prisma as never, "o1", at);
    expect(tx.order.update).toHaveBeenCalledTimes(1);
    expect(tx.order.update).toHaveBeenCalledWith({
      where: { id: "o1" },
      data: { status: OrderStatus.DELIVERED, deliveredAt: at },
    });
    expect(tx.order.updateMany).not.toHaveBeenCalled();
  });

  it("without an expected status a P2025 (the order is gone) passes through: it is not the 409", async () => {
    const { tx, prisma } = fake(true);
    const gone = Object.assign(new Error("Record to update not found."), { code: "P2025" });
    tx.order.update.mockRejectedValueOnce(gone);
    await expect(markSaleDelivered(prisma as never, "o1", at)).rejects.toBe(gone);
  });

  it("any other error from the write passes through untouched (only P2025 is the 409)", async () => {
    const { tx, prisma } = fake(true);
    tx.order.update.mockRejectedValueOnce(new Error("connection lost"));
    await expect(markSaleDelivered(prisma as never, "o1", at, OrderStatus.PENDING)).rejects.toThrow(
      "connection lost",
    );
  });
});
