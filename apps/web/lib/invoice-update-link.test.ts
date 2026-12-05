import { UPDATE_FROM_ORDER_PARAM, invoiceUpdateFromOrderHref } from "./invoice-update-link";

describe("invoice update-from-order link (B1659)", () => {
  it("is exactly the query the invoice page reads", () => {
    expect(UPDATE_FROM_ORDER_PARAM).toBe("update=from-order");
    expect(invoiceUpdateFromOrderHref("inv-7")).toBe("/invoices/inv-7?update=from-order");
  });
});
