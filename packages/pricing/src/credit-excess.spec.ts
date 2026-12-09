import { uncreditedExcess } from "./credit-excess";
import { OVERPAID_EPSILON } from "./payment-confirmation";
import { roundMoney } from "./pricing";

const pay = (amount: number, method = "CASH", status = "PAID") => ({ amount, method, status });

/** W-1884: the one "paid beyond the total and not yet credited" figure, on the house cash-only basis. */
describe("uncreditedExcess", () => {
  it("an unapplied own memo of 20 nets out: cash 100, total 70 leaves 10 (master said 30)", () => {
    expect(uncreditedExcess({ payments: [pay(100)], total: 70, ownNotes: [{ amount: 20 }] })).toBe(
      10,
    );
  });

  it("the same cut again after that memo leaves nothing: cash 100, memo 20, total 80", () => {
    expect(uncreditedExcess({ payments: [pay(100)], total: 80, ownNotes: [{ amount: 20 }] })).toBe(
      0,
    );
  });

  it("an own memo applied to its own invoice nets out: cash 60, memo 10, total 50 leaves 0", () => {
    expect(
      uncreditedExcess({
        payments: [pay(60), pay(10, "CREDIT_NOTE")],
        total: 50,
        ownNotes: [{ amount: 10 }],
      }),
    ).toBe(0);
  });

  it("a credit applied from another invoice's memo is not cash: cash 60 + 40 credit, total 80 leaves 0", () => {
    expect(
      uncreditedExcess({ payments: [pay(60), pay(40, "CREDIT_NOTE")], total: 80, ownNotes: [] }),
    ).toBe(0);
  });

  it("an applied advance is not cash: cash 60 + 40 advance, total 80 leaves 0", () => {
    expect(
      uncreditedExcess({ payments: [pay(60), pay(40, "ADVANCE")], total: 80, ownNotes: [] }),
    ).toBe(0);
  });

  it("an own memo applied to another invoice still counts: cash 100, memo 20, total 70 leaves 10", () => {
    expect(uncreditedExcess({ payments: [pay(100)], total: 70, ownNotes: [{ amount: 20 }] })).toBe(
      10,
    );
  });

  it("a void own memo is not passed in, so the whole excess is open: cash 100, total 80 leaves 20", () => {
    expect(uncreditedExcess({ payments: [pay(100)], total: 80, ownNotes: [] })).toBe(20);
  });

  it("an unconfirmed payment is not paid", () => {
    expect(
      uncreditedExcess({ payments: [pay(100, "CASH", "PENDING")], total: 80, ownNotes: [] }),
    ).toBe(0);
  });

  it("rounds to cents and floors within the epsilon at 0", () => {
    expect(uncreditedExcess({ payments: [pay(0.7), pay(0.1)], total: 0.8, ownNotes: [] })).toBe(0);
    expect(
      uncreditedExcess({
        payments: [pay(100.1)],
        total: "70.00",
        ownNotes: [{ amount: "20.05" }],
      }),
    ).toBe(10.05);
  });

  it("parity: with no own memos it equals overpaidByOf on the cash split", () => {
    for (const [cash, total] of [
      [100, 80],
      [100, 100],
      [99.999, 100],
      [100.004, 100],
      [0, 50],
      [250.55, 100.1],
    ]) {
      expect(uncreditedExcess({ payments: [pay(cash)], total, ownNotes: [] })).toBe(
        // the house formula of overpaidByOf (api invoice-status.ts), pinned against the real one in the api parity spec
        roundMoney(cash - total) > OVERPAID_EPSILON ? roundMoney(cash - total) : 0,
      );
    }
  });
});
