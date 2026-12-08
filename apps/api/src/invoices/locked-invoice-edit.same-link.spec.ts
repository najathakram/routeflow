import { assertSameOrderLink } from "./locked-invoice-edit";

/**
 * W-1850 (T5): the pre-read named an order AND a customer; the lock was taken on the row as it is NOW. A change-customer
 * move that landed in between makes the pre-read's judgement stale, so the save is a 409 INVOICE_CHANGED_CONCURRENTLY
 * (the same refusal the order-link move gets).
 */
describe("assertSameOrderLink", () => {
  it("assertSameOrderLink refuses when the customer moved since the pre-read", () => {
    expect(() =>
      assertSameOrderLink(
        { orderId: null, customerId: "cust-b" } as never,
        { orderId: null, customerId: "cust-a" } as never,
      ),
    ).toThrow(
      expect.objectContaining({
        status: 409,
        response: expect.objectContaining({ code: "INVOICE_CHANGED_CONCURRENTLY" }),
      }),
    );
  });

  it("passes when order and customer are unchanged, and when a caller names no customer", () => {
    expect(() =>
      assertSameOrderLink(
        { orderId: "o1", customerId: "c1" } as never,
        { orderId: "o1", customerId: "c1" } as never,
      ),
    ).not.toThrow();
    expect(() => assertSameOrderLink({ orderId: "o1" }, { orderId: "o1" })).not.toThrow();
  });

  it("still refuses a moved order link", () => {
    expect(() => assertSameOrderLink({ orderId: "o2" }, { orderId: "o1" })).toThrow();
  });
});
