import { lineDiscountOf, type LineDiscountInput } from "./line-discount";
import { computeLineSubtotal } from "./pricing";
import { receiptLineAmounts } from "./receipt-line";

const base: LineDiscountInput = {
  storedSubtotal: 40,
  unitPrice: 10,
  originalPrice: null,
  priceType: "STANDARD",
  discount: 0,
  qty: 4,
  boxes: null,
  pieces: null,
  unitsPerBox: null,
  freeUnits: null,
};

describe("lineDiscountOf (W-1498)", () => {
  it("is 0 for a line sold at list with no discount", () => {
    expect(lineDiscountOf(base)).toBe(0);
  });

  it("returns the stored manual discount", () => {
    expect(lineDiscountOf({ ...base, discount: 3.5, storedSubtotal: 36.5 })).toBe(3.5);
  });

  it("adds the promotion saving: (original − charged) × units", () => {
    // 4 × (12 − 10) = 8
    expect(lineDiscountOf({ ...base, originalPrice: 12, priceType: "PROMO" })).toBe(8);
  });

  it("sums a promotion saving and a manual discount", () => {
    expect(
      lineDiscountOf({
        ...base,
        originalPrice: 12,
        priceType: "PROMO",
        discount: 1.25,
        storedSubtotal: 38.75,
      }),
    ).toBe(9.25);
  });

  it("prices a boxed line by its box split, never qty × unitPrice", () => {
    // 2 boxes + 6 loose of 12; box price 24 vs list 30 → saving (30−24) × 2.5 = 15.
    // qty 30 × 6 would wrongly give 180.
    const boxed = {
      ...base,
      qty: 30,
      boxes: 2,
      pieces: 6,
      unitsPerBox: 12,
      unitPrice: 24,
      storedSubtotal: 60,
      priceType: "PROMO",
    };
    expect(lineDiscountOf({ ...boxed, originalPrice: 30 })).toBe(15);
  });

  it("counts BOGO free units at list price", () => {
    // buy 3 get 1: 4 units, 1 free, unit 10 → list 40, charged 30.
    expect(lineDiscountOf({ ...base, freeUnits: 1, storedSubtotal: 30 })).toBe(10);
  });

  it("never goes negative when a line was sold above list", () => {
    expect(lineDiscountOf({ ...base, originalPrice: 8 })).toBe(0);
  });

  it("ignores a negative stored discount", () => {
    expect(lineDiscountOf({ ...base, discount: -5, storedSubtotal: 45 })).toBe(0);
  });

  it("rounds to cents (no float tail)", () => {
    // 3 × 0.3 − 3 × 0.1 is 0.6000000000000001 in raw floats.
    expect(
      lineDiscountOf({
        ...base,
        qty: 3,
        unitPrice: 0.1,
        originalPrice: 0.3,
        priceType: "PROMO",
        storedSubtotal: 0.3,
      }),
    ).toBe(0.6);
  });

  it("BOGO boxed partial under the paid-basis cap: unit 10, 4 a box, 2 boxes 0 free, stored 15", () => {
    expect(
      lineDiscountOf({
        ...base,
        unitPrice: 10,
        qty: 8,
        boxes: 2,
        pieces: 0,
        unitsPerBox: 4,
        freeUnits: 0,
        storedSubtotal: 15,
      }),
    ).toBe(5);
  });

  it("final capped partial: 0 boxes 2 pieces, 1 free, stored 0", () => {
    expect(
      lineDiscountOf({
        ...base,
        unitPrice: 10,
        qty: 2,
        boxes: 0,
        pieces: 2,
        unitsPerBox: 4,
        freeUnits: 1,
        storedSubtotal: 0,
      }),
    ).toBe(5);
  });

  it("MANUAL upsell list 10, unit 12, qty 10, line discount 5, stored 115", () => {
    expect(
      lineDiscountOf({
        ...base,
        unitPrice: 12,
        originalPrice: 10,
        priceType: "MANUAL",
        qty: 10,
        discount: 5,
        storedSubtotal: 115,
      }),
    ).toBe(5);
  });

  it("SPECIAL below list, struck: list 10, unit 8, 3 boxes, stored 24", () => {
    expect(
      lineDiscountOf({
        ...base,
        unitPrice: 8,
        originalPrice: 10,
        priceType: "SPECIAL",
        qty: 36,
        boxes: 3,
        pieces: 0,
        unitsPerBox: 12,
        storedSubtotal: 24,
      }),
    ).toBe(6);
  });

  it("SPECIAL tier above list shows no discount", () => {
    expect(
      lineDiscountOf({
        ...base,
        unitPrice: 12,
        originalPrice: 10,
        priceType: "SPECIAL",
        qty: 2,
        storedSubtotal: 24,
      }),
    ).toBe(0);
  });

  it("STANDARD boxed piece partial, cumulatively rounded: unit 10, upb 6, 0 boxes 1 piece, stored 1.66", () => {
    expect(
      lineDiscountOf({
        ...base,
        unitPrice: 10,
        qty: 1,
        boxes: 0,
        pieces: 1,
        unitsPerBox: 6,
        storedSubtotal: 1.66,
      }),
    ).toBe(0);
  });

  it("promoted boxed partial with a 1-cent telescoping gap reports the recomputed discount, not ±0.01", () => {
    const shape = { qty: 1, boxes: 0, pieces: 1, unitsPerBox: 6 };
    const cls = (unitPrice: number) => computeLineSubtotal({ unitPrice, ...shape });
    const out = lineDiscountOf({
      ...base,
      ...shape,
      unitPrice: 10,
      originalPrice: 13,
      priceType: "PROMO",
      storedSubtotal: 1.66, // one cent under cls(10) = 1.67: inside the agreement band
    });
    expect(out).toBe(Math.round((cls(13) - cls(10)) * 100) / 100);
  });

  it("old line, boxes set, no pack, originalPrice null, stored 25 (unit × qty 150)", () => {
    expect(
      lineDiscountOf({
        ...base,
        unitPrice: 1,
        qty: 150,
        boxes: 25,
        pieces: null,
        unitsPerBox: null,
        storedSubtotal: 25,
      }),
    ).toBe(0);
  });

  it("legacy STANDARD line with originalPrice 12, unit 10, qty 5 matches receiptLineAmounts discount", () => {
    const out = lineDiscountOf({
      ...base,
      qty: 5,
      originalPrice: 12,
      priceType: "STANDARD",
      storedSubtotal: 50,
    });
    expect(out).toBe(10);
    expect(out).toBe(
      receiptLineAmounts({ unitPrice: 10, originalPrice: 12, priceType: "STANDARD", qty: 5 })
        .discount,
    );
  });

  it("price part equals receiptLineAmounts(...).discount when the list shows, no free items, no manual discount", () => {
    const shapes = [
      { unitPrice: 9, originalPrice: 10, priceType: "DISCOUNTED", qty: 5 },
      { unitPrice: 8, originalPrice: 10, priceType: "SPECIAL", qty: 3 },
      {
        unitPrice: 24,
        originalPrice: 30,
        priceType: "PROMO",
        qty: 14,
        boxes: 1,
        pieces: 2,
        unitsPerBox: 12,
      },
      { unitPrice: 12, originalPrice: 10, priceType: "SPECIAL", qty: 2 },
    ];
    for (const s of shapes) {
      const stored = computeLineSubtotal({
        unitPrice: s.unitPrice,
        qty: s.qty,
        boxes: s.boxes ?? null,
        pieces: s.pieces ?? null,
        unitsPerBox: s.unitsPerBox ?? null,
      });
      const mine = lineDiscountOf({
        ...base,
        boxes: s.boxes ?? null,
        pieces: s.pieces ?? null,
        unitsPerBox: s.unitsPerBox ?? null,
        unitPrice: s.unitPrice,
        originalPrice: s.originalPrice,
        priceType: s.priceType,
        qty: s.qty,
        storedSubtotal: stored,
      });
      expect(mine).toBe(receiptLineAmounts(s).discount);
    }
  });
});
