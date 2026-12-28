import { billedTaxRounding, sumSignedMoney } from "./sum-money";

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

describe("billedTaxRounding", () => {
  it("takes a cent either way", () => {
    expect(billedTaxRounding(2.15, [2.14], 26)).toBe(-0.01);
    expect(billedTaxRounding(6.27, [4.13, 2.15], 76)).toBe(0.01);
  });
  it("never takes a real difference: 1.00 more, or a tax the bills don't charge", () => {
    expect(billedTaxRounding(6.27, [5.13, 2.14], 76)).toBe(0);
    expect(billedTaxRounding(2.14, [0], 26)).toBe(0);
  });
  it("1.00 raised to 100.00: the 0.25 its read-back rate is off is taken, 9 % typed for 8.25 % is not", () => {
    expect(billedTaxRounding(8, [8.25], 100, 1)).toBe(0.25);
    expect(billedTaxRounding(8, [9], 100, 1)).toBe(0);
  });
  it("a large order: 1.78 on 35,310.10 is a real difference, never rounding", () => {
    expect(billedTaxRounding(2913.08, [1456.54, 1458.32], 35310.1)).toBe(0);
    expect(billedTaxRounding(2913.08, [1456.54, 1456.55], 35310.1)).toBe(0.01);
  });
  it("is 0 with no bill", () => {
    expect(billedTaxRounding(0.01, [], 200)).toBe(0);
  });
});
