import { amountOverPriceText, resolveAmountOff } from "./amount-off";

describe("resolveAmountOff (W-1764: one amount-off rule, never a clamp)", () => {
  it("6.50 off 5.00 is refused, never clamped", () => {
    expect(resolveAmountOff(6.5, 5)).toEqual({
      ok: false,
      refused: "AMOUNT_OVER_PRICE",
      max: 5,
    });
  });

  it("an amount equal to the price is allowed", () => {
    expect(resolveAmountOff(5, 5)).toEqual({ ok: true, unitPrice: 0 });
  });

  it("an ordinary amount comes off the anchor, rounded", () => {
    expect(resolveAmountOff(2.5, 10)).toEqual({ ok: true, unitPrice: 7.5 });
  });

  it("a negative amount is refused", () => {
    expect(resolveAmountOff(-1, 5)).toEqual({ ok: false, refused: "NEGATIVE" });
  });

  it("the figure the sentence names is always accepted", () => {
    const r = resolveAmountOff(4, 3.336);
    expect(r).toEqual({ ok: false, refused: "AMOUNT_OVER_PRICE", max: 3.34 });
    if (r.ok || r.refused !== "AMOUNT_OVER_PRICE") throw new Error("expected a refusal with max");
    expect(resolveAmountOff(r.max, 3.336)).toEqual({ ok: true, unitPrice: 0 });
  });

  it("the sentence is the counter's", () => {
    expect(amountOverPriceText(5)).toBe("That's more than the price. Enter $5.00 or less.");
  });
});
