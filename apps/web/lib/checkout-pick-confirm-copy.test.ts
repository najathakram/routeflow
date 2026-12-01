import { checkoutPickConfirmCopy } from "@routeflow/types/plan-pick-copy";

// AUTOPAY-1 W2 (SA-C 7307199290): the confirm states every charge the click causes, today's part-month and the first full
// month; web reads it from this one helper (mobile's PR-M will too).
describe("checkoutPickConfirmCopy", () => {
  const c = checkoutPickConfirmCopy({
    planName: "Core",
    checkoutLines: [{ name: "Core", quantity: 1, monthly: "$99.00" }],
    total: "$99.00",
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

// AUTOPAY-1 W2 fix round (R-664 MAJOR): the confirm lists every line the checkout bills (the server's `change.checkoutLines`),
// a trial's add-on too, and the month's total when there is more than one line.
describe("checkoutPickConfirmCopy with the checkout's lines", () => {
  const c = checkoutPickConfirmCopy({
    planName: "Core",
    checkoutLines: [
      { name: "Core", quantity: 1, monthly: "$99.00" },
      { name: "Forecasting", quantity: 2, monthly: "$50.00" },
    ],
    total: "$149.00",
    firstChargeDay: "January 1, 2027",
  });

  it("lists the plan, each add-on with its quantity, the total, then today's part-month", () => {
    expect(c.lines).toEqual([
      "Core is $99.00 a month.",
      "Forecasting (2) is $50.00 a month.",
      "In all, $149.00 a month.",
      "Today you pay only for the days until January 1, 2027. Your first full month is charged on January 1, 2027.",
    ]);
  });
});
