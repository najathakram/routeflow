import { firstChargeClaim, firstChargeEmail, type FirstChargeFacts } from "./first-charge-notice";

const facts: FirstChargeFacts & { businessName: string; zone: string } = {
  stage: "SAVED",
  stripeSubId: "sub_acme",
  chargeAt: new Date("2027-01-01T12:00:00.000Z"),
  amount: 100,
  last4: "4242",
  first: true,
  status: "ACTIVE",
  businessName: "Acme Retail",
  zone: "America/Chicago",
};

describe("firstChargeEmail (W-2917 P3, the words)", () => {
  it("saved: the amount, the day, the card and how to stop it", () => {
    const t = firstChargeEmail(facts);
    expect(t.subject).toBe("Card added — Acme Retail");
    expect(t.text).toContain(
      "Your first charge is $100.00 on January 1, 2027, to the card ending in 4242. After that, you pay every month on the 1st.",
    );
    expect(t.text).toContain("To stop it, open Billing and cancel your plan before that day.");
  });

  it.each([
    ["READ_ONLY", true],
    ["SUSPENDED", false],
    ["CANCELLED", false],
  ])("%s: support stops it; Open Billing only where the page opens (%s)", (status, opens) => {
    const t = firstChargeEmail({ ...facts, status });
    expect(t.text).toContain("To stop it, contact RouteFlow support before that day.");
    expect(t.text).not.toContain("cancel your plan");
    expect(/settings\/billing/.test(t.text + t.html)).toBe(opens);
  });

  it("a month already paid: next, never first; a bank account: no card digits", () => {
    const t = firstChargeEmail({ ...facts, stage: "7D", first: false, last4: null });
    expect(t.subject).toBe("Your next charge is on January 1, 2027 — Acme Retail");
    expect(t.text).toContain(", to the payment method you saved.");
    expect(t.text).not.toMatch(/first charge|ending in/);
  });

  it("saved is claimed once per card, the reminders once per charge date", () => {
    expect(firstChargeClaim(facts)).toEqual({ milestone: "CARD_CHARGE_SAVED", key: "sub_acme" });
    expect(firstChargeClaim({ ...facts, stage: "1D" })).toEqual({
      milestone: "CARD_CHARGE_1D",
      key: "2027-01-01T12:00:00.000Z",
    });
  });
});
