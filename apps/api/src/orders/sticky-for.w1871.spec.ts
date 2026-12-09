import { buyerShownPrice, stickyFor } from "./units-prices-v2";

// W-1871: the buyer's shown price (catalog, dashboard tiles, cart check) must match what order create books.
describe("stickyFor / buyerShownPrice and a remembered price from an old pack size", () => {
  const product = { id: "p1", pricePerUnit: 42, unitsPerBox: 24 };
  const row = (lastUnitsPerBox: number | null) => ({
    p1: { stickyPrice: 50, lastUnitsPerBox },
  });

  it("a known mismatch is not remembered: the shown price is the tier price", () => {
    expect(stickyFor(row(12).p1, { unitsPerBox: 24 })).toBeNull();
    expect(buyerShownPrice(null, product, 1, row(12))).toBe(42);
  });
  it("same pack, or a null row pack (neutral, lead ruling 2026-12-08): the sticky price is shown", () => {
    expect(buyerShownPrice(null, product, 1, row(24))).toBe(50);
    expect(buyerShownPrice(null, product, 1, row(null))).toBe(50);
  });
  it("a loose product (null or 1) against a row sold boxed is a conflict; null against null is not", () => {
    expect(stickyFor(row(12).p1, { unitsPerBox: null })).toBeNull();
    expect(stickyFor(row(null).p1, { unitsPerBox: null })).toBe(50);
    expect(stickyFor(row(12).p1, {})).toBe(50);
  });

  describe("a legacy pack of 0 (W-1871 row 5): unknown, as the web reads it through packOf", () => {
    it("0 on either side is no conflict: the sticky price stays", () => {
      expect(stickyFor({ stickyPrice: 50, lastUnitsPerBox: 12 }, { unitsPerBox: 0 })).toBe(50);
      expect(stickyFor({ stickyPrice: 50, lastUnitsPerBox: 0 }, { unitsPerBox: 24 })).toBe(50);
    });
  });
});
