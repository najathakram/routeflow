import { loadOrdersForSaleJudgement } from "./order-sale-judgement";

const order = (id: string) => ({
  id,
  customerId: "c1",
  counterSale: false,
  fulfillPath: "ROUTE",
});

describe("loadOrdersForSaleJudgement", () => {
  const make = () => {
    const db = {
      orderItem: {
        findMany: jest.fn().mockResolvedValue([
          { orderId: "o1", productId: "p1" },
          { orderId: "o2", productId: "p2" },
          { orderId: "o2", productId: "p1" },
        ]),
      },
      product: { findMany: jest.fn().mockResolvedValue([{ id: "p1", trackedCategoryId: "cat" }]) },
      orderRevision: {
        findMany: jest.fn().mockResolvedValue([{ orderId: "o2", revisionNumber: 3 }]),
      },
    };
    return { db, prisma: { forTenant: () => db } as any };
  };

  it("loads a run's orders in a fixed number of queries and groups rows by order", async () => {
    const { db, prisma } = make();
    const out = await loadOrdersForSaleJudgement(prisma, [order("o1"), order("o2")]);
    expect(
      db.orderItem.findMany.mock.calls.length +
        db.product.findMany.mock.calls.length +
        db.orderRevision.findMany.mock.calls.length,
    ).toBe(3);
    expect(out.get("o1")!.items).toHaveLength(1);
    expect(out.get("o2")!.items).toHaveLength(2);
    expect(out.get("o1")!.revisions).toHaveLength(0);
    expect(out.get("o2")!.revisions).toHaveLength(1);
  });
});
