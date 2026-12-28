import { lineMarginOf, windowMarginOf } from "./product-margin";
import type { ProductSaleFact } from "./sales-facts.types";

const fact = (over: Partial<ProductSaleFact> = {}): ProductSaleFact => ({
  lineId: "l1",
  lineCreatedAt: new Date("2026-06-10T10:00:00Z"),
  invoiceId: "i1",
  invoiceNumber: "INV-1",
  invoiceStatus: "PAID",
  issueDate: new Date("2026-06-10T00:00:00Z"),
  invoiceCreatedAt: new Date("2026-06-10T09:00:00Z"),
  orderId: null,
  orderNumber: null,
  customerId: "c1",
  customerName: "Acme Foods",
  qty: 10,
  subtotal: 25,
  unitPrice: 2.5,
  originalPrice: null,
  priceType: "STANDARD",
  boxes: null,
  pieces: null,
  unitsPerBox: null,
  unitLabel: "piece",
  ...over,
});

describe("lineMarginOf (W-1498 T3)", () => {
  it("a boxed line is costed over its PIECES: 2 boxes x 12 at 1.50 -> cost 36, margin 12, 25%", () => {
    const f = fact({ qty: 24, boxes: 2, pieces: 0, unitsPerBox: 12, subtotal: 48 });
    expect(lineMarginOf(f, 12, () => 1.5)).toEqual({
      costOfSale: 36,
      margin: 12,
      marginFraction: 0.25,
    });
  });

  it("a boxed snapshot with no split (B644: pieces unknown) is uncosted, not guessed", () => {
    const f = fact({ qty: 2, boxes: null, pieces: null, unitsPerBox: 12, subtotal: 48 });
    expect(lineMarginOf(f, 12, () => 1.5)).toBeNull();
  });

  it("an unknown piece cost is uncosted, and the lookup receives the sale day", () => {
    const seen: Date[] = [];
    const f = fact();
    expect(
      lineMarginOf(f, null, (line) => {
        seen.push(line.issueDate);
        return null;
      }),
    ).toBeNull();
    expect(seen).toEqual([f.issueDate]);
  });
});

describe("windowMarginOf (W-1498 T5)", () => {
  it("sums the costed lines and counts the uncosted ones", () => {
    const costed = fact({ lineId: "a" });
    const uncosted = fact({
      lineId: "b",
      subtotal: 10,
      issueDate: new Date("2026-06-11T00:00:00Z"),
    });
    const lookup = (f: { issueDate: Date }) =>
      f.issueDate.getTime() === costed.issueDate.getTime() ? 1.2 : null;
    expect(windowMarginOf([costed, uncosted], null, lookup, 0)).toEqual({
      costedGross: 25,
      costOfSale: 12,
      margin: 13,
      marginFraction: 0.52,
      uncostedLines: 1,
      landedCostTrueUp: 0,
    });
  });

  it("no costed lines -> zeros, null fraction", () => {
    expect(windowMarginOf([fact()], null, () => null, 0)).toEqual({
      costedGross: 0,
      costOfSale: 0,
      margin: 0,
      marginFraction: null,
      uncostedLines: 1,
      landedCostTrueUp: 0,
    });
    expect(windowMarginOf([], null, () => 1, 0)).toEqual({
      costedGross: 0,
      costOfSale: 0,
      margin: 0,
      marginFraction: null,
      uncostedLines: 0,
      landedCostTrueUp: 0,
    });
  });

  it("W-2036 T21: the product's landed-cost true-up is in costOfSale and the margin, and on its own field (wrong: 12.00)", () => {
    const costed = fact({ lineId: "a" });
    expect(windowMarginOf([costed], null, () => 1.2, 72)).toEqual({
      costedGross: 25,
      costOfSale: 84,
      margin: -59,
      marginFraction: -2.36,
      uncostedLines: 0,
      landedCostTrueUp: 72,
    });
  });
});
