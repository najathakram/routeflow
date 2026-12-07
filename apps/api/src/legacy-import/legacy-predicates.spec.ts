import { isProductUseLine } from "./legacy-predicates";

const ok = {
  kind: "PRODUCT" as const,
  itemName: "Acme Widget",
  description: null,
  quantity: 2,
  total: 10,
  voided: false,
  documentKind: "INVOICE" as const,
};

describe("isProductUseLine", () => {
  it("is true for a plain product line", () => {
    expect(isProductUseLine(ok)).toBe(true);
  });

  it("excludes an unmarked word-list hit (shipping, fee, tax) until it is marked", () => {
    for (const itemName of ["Shipping", "Card Fee", "Sales Tax"]) {
      expect(isProductUseLine({ ...ok, itemName })).toBe(false);
    }
  });

  it("a mark wins over the word list", () => {
    expect(isProductUseLine({ ...ok, itemName: "Shipping" }, "PRODUCT")).toBe(true);
    expect(isProductUseLine({ ...ok, itemName: "Acme Widget" }, "SHIPPING")).toBe(false);
  });

  it("is false for TAX/OTHER kinds, voids, zero lines, qty below 0 and credit documents", () => {
    expect(isProductUseLine({ ...ok, kind: "OTHER" })).toBe(false);
    expect(isProductUseLine({ ...ok, kind: "SHIPPING" })).toBe(false);
    expect(isProductUseLine({ ...ok, voided: true })).toBe(false);
    expect(isProductUseLine({ ...ok, total: 0 })).toBe(false);
    expect(isProductUseLine({ ...ok, quantity: -1 })).toBe(false);
    expect(isProductUseLine({ ...ok, documentKind: "NEGATIVE_UNKNOWN" })).toBe(false);
    expect(isProductUseLine({ ...ok, documentKind: "CREDIT_MEMO" })).toBe(false);
  });

  it("a REFUND_RECEIPT line is excluded; invoices and sales receipts count", () => {
    expect(isProductUseLine({ ...ok, documentKind: "REFUND_RECEIPT" })).toBe(false);
    expect(isProductUseLine({ ...ok, documentKind: "SALES_RECEIPT" })).toBe(true);
  });

  it("a PRODUCT mark wins over a tax-word OTHER, but never over a void or credit document", () => {
    const vat = { ...ok, itemName: "VAT Pack 6", kind: "OTHER" as const };
    expect(isProductUseLine(vat)).toBe(false);
    expect(isProductUseLine(vat, "PRODUCT")).toBe(true);
    expect(isProductUseLine({ ...vat, documentKind: "CREDIT_MEMO" }, "PRODUCT")).toBe(false);
    expect(isProductUseLine({ ...vat, voided: true }, "PRODUCT")).toBe(false);
  });

  it("documentKind and voided are required inputs", () => {
    const { documentKind: _k, ...noKind } = ok;
    // @ts-expect-error documentKind is required
    isProductUseLine(noKind);
    const { voided: _v, ...noVoid } = ok;
    // @ts-expect-error voided is required
    isProductUseLine(noVoid);
  });
});
