import { sumSignedMoney } from "./sum-money";

describe("sumSignedMoney", () => {
  it("sums in whole cents with no float noise", () => {
    expect(sumSignedMoney([0.1, 0.2])).toBe(0.3);
    expect(sumSignedMoney([12.5, 7.25])).toBe(19.75);
  });
  it("carries the sign: a negative amount subtracts and never throws", () => {
    expect(sumSignedMoney([10, -2.5])).toBe(7.5);
    expect(sumSignedMoney([-1.005, -2])).toBe(-3.01);
  });
  it("counts null, undefined and non-finite as zero, and reads numeric strings", () => {
    expect(sumSignedMoney([null, undefined, Number.NaN, "4.50", 1])).toBe(5.5);
  });
  it("is 0 for an empty list", () => {
    expect(sumSignedMoney([])).toBe(0);
  });
});
