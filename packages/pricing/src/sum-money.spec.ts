import { sumMoney } from "./sum-money";

describe("sumMoney", () => {
  it("sums in whole cents with no float noise", () => {
    expect(sumMoney([0.1, 0.2])).toBe(0.3);
    expect(sumMoney([12.5, 7.25])).toBe(19.75);
  });
  it("carries the sign: a negative amount subtracts and never throws", () => {
    expect(sumMoney([10, -2.5])).toBe(7.5);
    expect(sumMoney([-1.005, -2])).toBe(-3.01);
  });
  it("counts null, undefined and non-finite as zero, and reads numeric strings", () => {
    expect(sumMoney([null, undefined, Number.NaN, "4.50", 1])).toBe(5.5);
  });
  it("is 0 for an empty list", () => {
    expect(sumMoney([])).toBe(0);
  });
});
