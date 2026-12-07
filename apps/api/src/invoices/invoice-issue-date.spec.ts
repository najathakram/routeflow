import { orderInvoiceIssueDate } from "./invoice-issue-date";

/** The one anchor an invoice built from an order is issued on, and its Net N counted from (IF-1S.7 7b, R-2413/R-2414). */
describe("orderInvoiceIssueDate", () => {
  const now = new Date("2026-12-07T02:00:00Z"); // 6 Dec 21:00 in New York, 7 Dec in UTC

  it("a backdated order issues on its order date", () => {
    const orderDate = new Date("2026-11-20T00:00:00Z");
    expect(orderInvoiceIssueDate(orderDate, "America/New_York", now)).toBe(orderDate);
  });

  it("an order with no order date issues on the tenant's today, in the tenant's zone", () => {
    expect(orderInvoiceIssueDate(null, "America/New_York", now).toISOString()).toBe(
      "2026-12-06T00:00:00.000Z",
    );
    expect(orderInvoiceIssueDate(undefined, "UTC", now).toISOString()).toBe(
      "2026-12-07T00:00:00.000Z",
    );
  });
});
