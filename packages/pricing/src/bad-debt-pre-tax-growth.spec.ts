import { badDebtPreTax, badDebtPreTaxGrowth } from "./bad-debt-pre-tax";

describe("badDebtPreTaxGrowth (W-1797)", () => {
  it("is the pre-tax of the new balance minus the open pre-tax, to the cent", () => {
    // 107.00 invoice (7.00 tax), 60.00 written off first: preTax 56.07; the bounce grows it to 107.00
    const open = badDebtPreTax(60, 107, 7);
    expect(open).toBe(56.07);
    expect(badDebtPreTaxGrowth(107, 107, 7, open)).toBe(43.93);
    expect(open + badDebtPreTaxGrowth(107, 107, 7, open)).toBeCloseTo(100, 2);
  });
  it("is 0 on an untaxed invoice that grows by 0, and handles a non-positive total", () => {
    expect(badDebtPreTaxGrowth(60, 100, 0, 60)).toBe(0);
    expect(badDebtPreTaxGrowth(10, 0, 0, 0)).toBe(0);
  });
});
