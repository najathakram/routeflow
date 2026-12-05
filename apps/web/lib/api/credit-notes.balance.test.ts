import { openCreditBalance } from "./credit-notes";

// B1660 PR-2b: a voided memo has nothing left to spend, whatever amount and amountUsed say.
describe("openCreditBalance", () => {
  it("VOID: 0, even when nothing was used (the full amount is not 'left')", () => {
    expect(openCreditBalance({ status: "VOID", amount: 20, amountUsed: 0 })).toBe(0);
  });

  it("VOID: 0 when part of it had been used before the void", () => {
    expect(openCreditBalance({ status: "VOID", amount: 20, amountUsed: 5 })).toBe(0);
  });

  it("ISSUED, partly used: amount minus amountUsed, to the cent", () => {
    expect(openCreditBalance({ status: "ISSUED", amount: 20, amountUsed: 7.35 })).toBe(12.65);
  });

  it("ISSUED, unused: the whole amount", () => {
    expect(openCreditBalance({ status: "ISSUED", amount: 20, amountUsed: 0 })).toBe(20);
  });

  it("APPLIED: 0", () => {
    expect(openCreditBalance({ status: "APPLIED", amount: 20, amountUsed: 20 })).toBe(0);
  });
});
