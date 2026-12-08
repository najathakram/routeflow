import { stockKpis } from "./stock-kpis";

/** OB-2 (F094): the Out of stock and Total Products KPIs count active, non-family products only. */
const rows = [
  { id: "a", currentStock: 0, isActive: true, totalValue: 0 },
  { id: "b", currentStock: 0, isActive: false, totalValue: 0 },
  { id: "c", currentStock: 5, isActive: true, totalValue: 50 },
  { id: "d", currentStock: 0, isActive: true, kind: "FAMILY", totalValue: null },
];

describe("stockKpis", () => {
  it("out of stock is 1: active at 0 only (master formula counts 3)", () => {
    expect(rows.filter((r) => r.currentStock <= 0).length).toBe(3);
    expect(stockKpis(rows).outOfStock).toBe(1);
  });

  it("total products counts the active non-family rows", () => {
    expect(stockKpis(rows).total).toBe(2);
  });

  it("stock value is unchanged: inactive stock on hand still counts", () => {
    const withInactiveStock = [
      ...rows,
      { id: "e", currentStock: 4, isActive: false, totalValue: 40 },
    ];
    expect(stockKpis(withInactiveStock).stockValue).toBe(90);
    expect(stockKpis(withInactiveStock).outOfStock).toBe(1);
  });

  it("a row from an older API with no kind counts as standalone", () => {
    expect(
      stockKpis([{ id: "x", currentStock: -1, isActive: true, totalValue: null }]).outOfStock,
    ).toBe(1);
  });
});
