import { isProductUseLine } from "./legacy-predicates";

const ok = {
  kind: "PRODUCT" as const,
  itemName: "Acme Widget",
  description: null,
  quantity: 2,
  total: 10,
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
});
