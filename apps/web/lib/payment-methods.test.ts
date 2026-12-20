import { paymentSourceLabel } from "./payment-methods";

describe("paymentSourceLabel words the source (W-2128)", () => {
  it.each([
    ["CREDIT_CARD", true, "Paid online by card"],
    ["ACH", true, "Paid online by bank transfer"],
    ["CASH", false, "Cash"],
    ["CREDIT_CARD", false, "Credit card"],
    ["CHECK", undefined, "Check"],
  ])("%s paidOnline=%s reads %s", (method, paidOnline, label) => {
    expect(paymentSourceLabel(method, paidOnline)).toBe(label);
  });
});
