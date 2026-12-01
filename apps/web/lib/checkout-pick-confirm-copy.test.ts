import { checkoutPickConfirmCopy } from "@routeflow/types/plan-pick-copy";

// AUTOPAY-1 W2 (SA-C 7307199290): the confirm states every charge the click causes, today's part-month and the first full
// month; web reads it from this one helper (mobile's PR-M will too).
describe("checkoutPickConfirmCopy", () => {
  const c = checkoutPickConfirmCopy({
    planName: "Core",
    monthly: "$99.00",
    firstChargeDay: "January 1, 2027",
  });

  it("titles the plan", () => {
    expect(c.title).toBe("Start the Core plan");
  });

  it("says the monthly price, today's part-month, and the first full month's day", () => {
    expect(c.lines).toEqual([
      "Core is $99.00 a month.",
      "Today you pay only for the days until January 1, 2027. Your first full month is charged on January 1, 2027.",
    ]);
  });

  it("the note is true for the embedded and the redirect checkout", () => {
    expect(c.note).toBe("You'll add your card on the next screen, in Stripe's secure checkout.");
  });

  it("the buttons", () => {
    expect([c.confirm, c.dismiss]).toEqual(["Continue to payment", "Not now"]);
  });
});
