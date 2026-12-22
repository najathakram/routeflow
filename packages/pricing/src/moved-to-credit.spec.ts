import { MOVED_TO_CREDIT_LABEL, movedToCreditWords } from "./moved-to-credit";

describe("a payment row lowered to 0.00 is never shown without words (W-2591)", () => {
  it("says it for a PAID row at 0.00, however the amount arrives", () => {
    for (const amount of [0, "0", "0.00", 0.004])
      expect(movedToCreditWords({ amount, status: "PAID" })).toBe("Moved to credit");
    // the statement and the customer's list hold confirmed money only and send no status
    expect(movedToCreditWords({ amount: 0 })).toBe(MOVED_TO_CREDIT_LABEL);
  });
  it("says nothing for money still on the invoice, or a row that has its own words", () => {
    expect(movedToCreditWords({ amount: "0.01", status: "PAID" })).toBeNull();
    for (const status of ["VOID", "DRAFT", "PENDING"])
      expect(movedToCreditWords({ amount: 0, status })).toBeNull();
    for (const amount of [null, undefined, "", "abc"])
      expect(movedToCreditWords({ amount, status: "PAID" })).toBeNull();
  });
});
