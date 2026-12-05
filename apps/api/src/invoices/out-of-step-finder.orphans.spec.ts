/**
 * B1659 link guard P1 (R-1649 item 5, OPEN-3): the daily sweep also reads an order that has NO live invoice but a live
 * line still counted as invoiced (a stale `invoicedQty` left after the last invoice was voided or deleted). It reports
 * COUNTER_DRIFT only, through the same predicate fed an empty invoice list. The default read (the issue gate, Update from
 * order) is unchanged: it still needs a live invoice.
 */
import { findAllOutOfStepOrders, findOutOfStepOrders } from "./out-of-step-finder";

const T = "11111111-1111-4111-8111-111111111111";

const orphan = (over: { status?: string; invoicedQty?: number; deliveredQty?: number }) => ({
  id: "o-1",
  status: over.status ?? "CONFIRMED",
  lineItems: [
    {
      id: "li-1",
      name: null,
      productId: "p1",
      qty: 2,
      deliveredQty: over.deliveredQty ?? 0,
      invoicedQty: over.invoicedQty ?? 3,
      subtotal: 20,
      invoiceItems: [],
    },
  ],
  invoices: [],
});

const reader = (rows: unknown[]) => {
  const findMany = jest.fn(async () => rows);
  return { db: { order: { findMany } }, findMany };
};

describe("out-of-step finder: orders with no live invoice (OPEN-3)", () => {
  it("the sweep's read also asks for no-live-invoice orders with a live line still counted as invoiced", async () => {
    const { db, findMany } = reader([]);
    await findAllOutOfStepOrders(db, T);
    const where = (findMany.mock.calls[0] as unknown as [{ where: Record<string, unknown> }])[0]
      .where;
    expect(where.OR).toHaveLength(2);
    expect(JSON.stringify(where.OR)).toContain(
      '"lineItems":{"some":{"status":{"not":"CANCELLED"},"invoicedQty":{"gt":0}}}',
    );
  });

  it("the default read (issue gate, Update from order) still needs a live invoice", async () => {
    const { db, findMany } = reader([]);
    await findOutOfStepOrders(db, T, { orderId: "o-1" });
    const where = (findMany.mock.calls[0] as unknown as [{ where: Record<string, unknown> }])[0]
      .where;
    expect(where.OR).toBeUndefined();
    expect(where.invoices).toEqual({ some: { status: { not: "VOID" }, tenantId: T } });
  });

  it("D-5: an order whose only invoice is gone, a line still at invoicedQty 3, is COUNTER_DRIFT", async () => {
    const { db } = reader([orphan({})]);
    const { found } = await findOutOfStepOrders(db, T, { orphans: true });
    expect(found).toEqual([
      {
        orderId: "o-1",
        orderStatus: "CONFIRMED",
        high: true,
        reasons: ["COUNTER_DRIFT"],
        invoices: [],
      },
    ]);
  });

  it("only COUNTER_DRIFT names such an order, even when the order is delivered and nothing is billed", async () => {
    const { db } = reader([orphan({ status: "DELIVERED", deliveredQty: 2 })]);
    const { found } = await findOutOfStepOrders(db, T, { orphans: true });
    expect(found.map((f) => f.reasons)).toEqual([["COUNTER_DRIFT"]]);
  });

  it("an order with no live invoice and a counter at zero is in step, not a finding", async () => {
    const { db } = reader([orphan({ status: "DELIVERED", deliveredQty: 2, invoicedQty: 0 })]);
    const { found } = await findOutOfStepOrders(db, T, { orphans: true });
    expect(found).toEqual([]);
  });
});
