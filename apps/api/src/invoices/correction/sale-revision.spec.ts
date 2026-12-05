import { saleRevisionOf } from "./sale-revision";

/**
 * B1611: the sale edit's extra meta for its `invoice.revised` row is its source, reason and stock lines only.
 * `writeRevised` always writes the full before/after revision figures (IF-2b), so a narrower line copy here was dead.
 */
describe("saleRevisionOf(...).auditExtra", () => {
  const stock = [{ productId: "p1", pieces: 2 }];
  const rev = saleRevisionOf(
    { invoiceId: "inv-1", expectedUpdatedAt: "2026-12-01T00:00:00.000Z", reason: "Short" },
    stock,
  );

  it("the edited invoice gets source, reason and stock, nothing else", () => {
    expect(rev.auditExtra("inv-1")).toEqual({ source: "sale-edit", reason: "Short", stock });
  });

  it("any other invoice gets nothing", () => {
    expect(rev.auditExtra("inv-2")).toBeUndefined();
  });

  it("IF-1S PR 8: a sibling of the edited invoice gets source, reason and the edited invoice's id, no stock", () => {
    const grouped = saleRevisionOf(
      {
        invoiceId: "inv-1",
        expectedUpdatedAt: "2026-12-01T00:00:00.000Z",
        reason: "Short",
        siblings: [{ invoiceId: "inv-3", expectedUpdatedAt: "2026-12-01T00:00:00.000Z" }],
      },
      stock,
    );
    expect(grouped.auditExtra("inv-3")).toEqual({
      source: "sale-edit",
      reason: "Short",
      editedInvoiceId: "inv-1",
    });
    expect(grouped.auditExtra("inv-1")).toEqual({ source: "sale-edit", reason: "Short", stock });
    expect(grouped.auditExtra("inv-2")).toBeUndefined();
  });
});
