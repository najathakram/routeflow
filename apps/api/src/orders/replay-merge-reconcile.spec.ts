import { ConflictException, Logger } from "@nestjs/common";
import { replayMergeReconcile } from "./replay-merge-reconcile";

/**
 * B1659 A-18: a merge replay on a post-delivery order whose invoices are OUT_OF_STEP asks the SAME rule as the fold's
 * judge and refuses with IDEMPOTENCY_REPLAY_NEEDS_RECONCILE, instead of running a reconcile that bails silently.
 */
function run(invoices: unknown[]) {
  const reconcile = jest.fn().mockResolvedValue(undefined);
  const order = {
    id: "o1",
    tenantId: "t",
    status: "DELIVERED",
    fulfillPath: "DELIVERY",
    shippedAt: null,
    lineItems: [
      { id: "a", qty: 10, invoicedQty: 6, deliveredQty: 10, status: "DELIVERED" },
      { id: "b", qty: 5, invoicedQty: 0, deliveredQty: 5, status: "DELIVERED" },
    ],
  };
  const prisma = {
    getTenantId: () => "t",
    forTenant: () => ({
      order: { findFirst: jest.fn().mockResolvedValue(order) },
      invoice: { count: jest.fn(), findMany: jest.fn().mockResolvedValue(invoices) },
      orderItem: {
        findMany: jest.fn().mockResolvedValue([{ name: "Product a" }, { name: "Product b" }]),
      },
    }),
  };
  const done = replayMergeReconcile(
    { prisma, featureConfig: undefined, logger: new Logger("x"), reconcile },
    "o1",
    "c1",
    undefined,
  );
  return { done, reconcile };
}
const productLine = (orderItemId: string | null, qty: number) => ({
  orderItemId,
  productId: "p-1",
  systemKind: null,
  description: "Product",
  qty,
});

describe("replayMergeReconcile on a post-delivery order (B1659 A-18)", () => {
  it("OUT_OF_STEP (an unlinked product line beside the partial): IDEMPOTENCY_REPLAY_NEEDS_RECONCILE, no reconcile", async () => {
    const { done, reconcile } = run([
      { id: "inv-1", items: [productLine("a", 6), productLine(null, 4)] },
    ]);
    const err = await done.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect((err as ConflictException).getResponse()).toMatchObject({
      code: "IDEMPOTENCY_REPLAY_NEEDS_RECONCILE",
      orderId: "o1",
    });
    expect(reconcile).not.toHaveBeenCalled();
  });

  it("PART_IN_STEP (the partial is linked and matches): the reconcile runs, skipping the in-place resync (guard)", async () => {
    const { done, reconcile } = run([{ id: "inv-1", items: [productLine("a", 6)] }]);
    await done;
    expect(reconcile).toHaveBeenCalledWith("o1", "c1", undefined, {
      postDeliveryEdit: true,
      skipInPlaceResync: true,
    });
  });
});
