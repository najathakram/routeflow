/**
 * B714: the operator invoices tab reads `customerId` from the route ("View invoices" on a customer) and passes it to the
 * list query. The rest is what the screen already sent: status for a status chip, isOverdue for Overdue, a trimmed
 * search, and a page of 50.
 */
import { INVOICE_SORTS, invoiceListParams } from "../lib/invoice-list-params";

describe("invoiceListParams", () => {
  it("All sends no status and no overdue flag, newest first", () => {
    expect(invoiceListParams({ filter: "ALL", search: "" })).toEqual({
      status: undefined,
      isOverdue: undefined,
      search: undefined,
      limit: 50,
      sortBy: "issueDate",
      sortOrder: "desc",
    });
  });

  // Row 02 follow-up (LT-4): the mobile list sorts on the server, by the web history's allow-listed keys.
  it("each sort chip sends its server sort key and order", () => {
    expect(INVOICE_SORTS.map((s) => s.id)).toEqual(["NEWEST", "OLDEST", "DUE", "TOTAL"]);
    const p = (sort: string) => {
      const r = invoiceListParams({ filter: "ALL", search: "", sort });
      return [r.sortBy, r.sortOrder];
    };
    expect(p("NEWEST")).toEqual(["issueDate", "desc"]);
    expect(p("OLDEST")).toEqual(["issueDate", "asc"]);
    expect(p("DUE")).toEqual(["dueDate", "asc"]);
    expect(p("TOTAL")).toEqual(["total", "desc"]);
  });

  it("an unknown sort falls back to newest first, never an unlisted key", () => {
    const r = invoiceListParams({ filter: "ALL", search: "", sort: "balanceDue" });
    expect([r.sortBy, r.sortOrder]).toEqual(["issueDate", "desc"]);
  });

  it("a status chip sends that status", () => {
    expect(invoiceListParams({ filter: "SENT", search: "" }).status).toBe("SENT");
  });

  it("Overdue sends isOverdue and no status", () => {
    const p = invoiceListParams({ filter: "OVERDUE", search: "" });
    expect(p.isOverdue).toBe(true);
    expect(p.status).toBeUndefined();
  });

  it("trims the search and drops an empty one", () => {
    expect(invoiceListParams({ filter: "ALL", search: "  INV-12 " }).search).toBe("INV-12");
    expect(invoiceListParams({ filter: "ALL", search: "   " }).search).toBeUndefined();
  });

  it("T17: carries the customer only when given", () => {
    expect(invoiceListParams({ filter: "SENT", search: "", customerId: "c1" })).toEqual({
      status: "SENT",
      isOverdue: undefined,
      search: undefined,
      limit: 50,
      sortBy: "issueDate",
      sortOrder: "desc",
      customerId: "c1",
    });
    expect("customerId" in invoiceListParams({ filter: "SENT", search: "" })).toBe(false);
    expect("customerId" in invoiceListParams({ filter: "SENT", search: "", customerId: "" })).toBe(
      false,
    );
  });
});
