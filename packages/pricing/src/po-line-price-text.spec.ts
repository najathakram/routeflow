import { poLinePriceText } from "./po-line-price-text";

// W-1479: the one text of a purchase-order line's cost read-out. Change is this order's cost against the
// AVERAGE cost; margin is the selling price over this order's cost. Both go through roundMoney.
describe("poLinePriceText (W-1479)", () => {
  const all = { lastPoPrice: 4.1, averageCost: 4.25, thisCost: 4.4, pricePerUnit: 5.5 };

  it("reads last, average, this order, change against average and margin", () => {
    expect(poLinePriceText(all)).toBe(
      "Last PO price 4.10, average 4.25, this order 4.40, +3.5%, margin 20.0%",
    );
  });

  it("rounds half away from zero at one decimal (the 4 dp snap, not a float tail)", () => {
    // 4.2 -> 4.4 is +4.7619%; 8 -> 8.01 is +0.125% -> +0.1 (half away); 8 -> 7.99 is -0.125% -> -0.1
    expect(poLinePriceText({ averageCost: 8, thisCost: 8.01 })).toBe(
      "Average 8.00, this order 8.01, +0.1%",
    );
    expect(poLinePriceText({ averageCost: 8, thisCost: 7.99 })).toBe(
      "Average 8.00, this order 7.99, -0.1%",
    );
    expect(poLinePriceText({ averageCost: 4.2, thisCost: 4.4 })).toBe(
      "Average 4.20, this order 4.40, +4.8%",
    );
  });

  it("an unchanged cost reads 0.0% with no sign", () => {
    expect(poLinePriceText({ averageCost: 4.25, thisCost: 4.25 })).toBe(
      "Average 4.25, this order 4.25, 0.0%",
    );
  });

  it("a zero or null average gives no change figure, never Infinity or NaN", () => {
    expect(poLinePriceText({ lastPoPrice: 4, averageCost: 0, thisCost: 4.4 })).toBe(
      "Last PO price 4.00, average 0.00, this order 4.40",
    );
    expect(poLinePriceText({ lastPoPrice: 4, averageCost: null, thisCost: 4.4 })).toBe(
      "Last PO price 4.00, this order 4.40",
    );
  });

  it("margin needs a positive price and a positive this-order cost; a loss is negative", () => {
    expect(poLinePriceText({ lastPoPrice: 4, thisCost: 4.4, pricePerUnit: 0 })).toBe(
      "Last PO price 4.00, this order 4.40",
    );
    expect(poLinePriceText({ lastPoPrice: 4, thisCost: 0, pricePerUnit: 5 })).toBe(
      "Last PO price 4.00",
    );
    expect(poLinePriceText({ lastPoPrice: 4, thisCost: 5, pricePerUnit: 4 })).toBe(
      "Last PO price 4.00, this order 5.00, margin -25.0%",
    );
  });

  it("margin brings the per-piece cost onto a boxed price (computeMarginFraction)", () => {
    // a 12-piece box sold at 60.00, piece cost 4.00: 48.00 a box, margin 20.0%
    expect(poLinePriceText({ thisCost: 4, pricePerUnit: 60, unitsPerBox: 12 })).toBe(
      "This order 4.00, margin 20.0%",
    );
  });

  it("returns null when the keys are absent (the viewer may not see cost)", () => {
    expect(poLinePriceText({})).toBeNull();
    expect(poLinePriceText({ thisCost: 4.4 })).toBeNull();
  });

  it("a cost viewer with no history reads a dash for the last PO price, never 0 or blank", () => {
    expect(
      poLinePriceText({ lastPoPrice: null, averageCost: null, thisCost: 4.4, pricePerUnit: null }),
    ).toBe("Last PO price \u2014, this order 4.40");
  });

  it("shows this order and margin for a visible viewer with no history (price known)", () => {
    expect(poLinePriceText({ thisCost: 4, pricePerUnit: 5 })).toBe("This order 4.00, margin 20.0%");
  });
});
