/** W-1498 T2: margin on one sold line. Expected values are hand-worked decimals. */
import { lineMarginAtCost } from "./index";

describe("lineMarginAtCost", () => {
  it("25.00 over 10 pieces at 1.20 -> cost 12, margin 13, 52%", () => {
    expect(lineMarginAtCost({ lineTotal: 25, pieces: 10, pieceCost: 1.2 })).toEqual({
      costOfSale: 12,
      margin: 13,
      marginFraction: 0.52,
    });
  });

  it("unknown pieces or unknown piece cost -> null (never a guess)", () => {
    expect(lineMarginAtCost({ lineTotal: 25, pieces: null, pieceCost: 1.2 })).toBeNull();
    expect(lineMarginAtCost({ lineTotal: 25, pieces: 10, pieceCost: null })).toBeNull();
  });

  it("a zero-total line has a margin but no fraction", () => {
    expect(lineMarginAtCost({ lineTotal: 0, pieces: 5, pieceCost: 1 })).toEqual({
      costOfSale: 5,
      margin: -5,
      marginFraction: null,
    });
  });

  it("rounds the cost to cents: 3 pieces x 0.333 = 0.999 -> 1.00", () => {
    const r = lineMarginAtCost({ lineTotal: 2, pieces: 3, pieceCost: 0.333 });
    expect(r?.costOfSale).toBe(1);
    expect(r?.margin).toBe(1);
    expect(r?.marginFraction).toBe(0.5);
  });
});
