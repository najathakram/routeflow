import { lineDiscountOf } from "./line-discount";

const base = {
  unitPrice: 10,
  originalPrice: null,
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
    expect(lineDiscountOf({ ...base, discount: 3.5 })).toBe(3.5);
  });

  it("adds the promotion saving: (original − charged) × units", () => {
    // 4 × (12 − 10) = 8
    expect(lineDiscountOf({ ...base, originalPrice: 12 })).toBe(8);
  });

  it("sums a promotion saving and a manual discount", () => {
    expect(lineDiscountOf({ ...base, originalPrice: 12, discount: 1.25 })).toBe(9.25);
  });

  it("prices a boxed line by its box split, never qty × unitPrice", () => {
    // 2 boxes + 6 loose of 12; box price 24 vs list 30 → saving (30−24) × 2.5 = 15.
    // qty 30 × 6 would wrongly give 180.
    const boxed = { ...base, qty: 30, boxes: 2, pieces: 6, unitsPerBox: 12, unitPrice: 24 };
    expect(lineDiscountOf({ ...boxed, originalPrice: 30 })).toBe(15);
  });

  it("counts BOGO free units at list price", () => {
    // buy 3 get 1: 4 units, 1 free, unit 10 → list 40, charged 30.
    expect(lineDiscountOf({ ...base, freeUnits: 1 })).toBe(10);
  });

  it("never goes negative when a line was sold above list", () => {
    expect(lineDiscountOf({ ...base, originalPrice: 8 })).toBe(0);
  });

  it("ignores a negative stored discount", () => {
    expect(lineDiscountOf({ ...base, discount: -5 })).toBe(0);
  });

  it("rounds to cents (no float tail)", () => {
    // 3 × 0.3 − 3 × 0.1 is 0.6000000000000001 in raw floats.
    expect(lineDiscountOf({ ...base, qty: 3, unitPrice: 0.1, originalPrice: 0.3 })).toBe(0.6);
  });
});
