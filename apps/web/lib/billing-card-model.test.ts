import type { SubscriptionView } from "@routeflow/types";
import { billingCardModel } from "./billing-card-model";

/** SA-777 / billing-ux.md: each of the five states, admin and operator, with the EXACT copy. */
const NOW = new Date("2026-10-15T12:00:00Z");
function view(over: Partial<SubscriptionView> = {}): SubscriptionView {
  return {
    planKey: "GROWTH",
    planName: "Growth",
    status: "ACTIVE",
    cycle: "MONTHLY",
    monthlyPrice: 149,
    annualPrice: 1490,
    isCustom: false,
    renewalAt: "2026-11-01T12:00:00.000Z",
    cancelAtPeriodEnd: false,
    downgradeToPlanKey: null,
    downgradeEffectiveAt: null,
    trialEndsAt: null,
    addons: [],
    paymentRequired: false,
    readOnlyReason: null,
    billingContactEmail: "dana@example.test",
    paymentMethodSummary: { brand: "visa", last4: "4242", expMonth: 12, expYear: 2027 },
    nextCharge: { amount: 149, date: "2026-11-01T12:00:00.000Z", dateLabel: "Nov 1" },
    ...over,
  };
}

describe("billingCardModel (SA-777)", () => {
  it("Current: pill, the next charge's amount and day, autopay sub line, only the portal button", () => {
    const m = billingCardModel(
      view({ billingState: "current", outstandingTotal: 0 }),
      "admin",
      NOW,
    )!;
    expect(m.pill).toEqual({ label: "Current", tone: "success" });
    expect(m.amountLine).toBe("$149.00 on Nov 1");
    expect(m.subLine).toBe("Autopay on · Visa •••• 4242 · next charge Nov 1");
    expect(m.pay).toBeNull();
    expect(m.portal).toBe(true);
  });

  it("card on file with cancelAtPeriodEnd true does not say Autopay on", () => {
    // AUTOPAY-1 PR-S: a scheduled cancel means no automatic payment is coming.
    const m = billingCardModel(
      view({ billingState: "current", cancelAtPeriodEnd: true }),
      "admin",
      NOW,
    )!;
    expect(m.subLine).not.toMatch(/Autopay on/);
    expect(m.subLine).toBe("Visa •••• 4242");
  });

  it("current: the line shows the next charge date and nextCharge.amount; with no preview it shows no amount", () => {
    // The amount is Stripe's preview of the next invoice (a $99 override, say), never the catalog price.
    const next = { amount: 99, date: "2026-11-01T12:00:00.000Z", dateLabel: "Nov 1" };
    const m = billingCardModel(view({ billingState: "current", nextCharge: next }), "admin", NOW)!;
    expect(m.amountLine).toBe("$99.00 on Nov 1");
    const none = billingCardModel(
      view({ billingState: "current", nextCharge: null }),
      "admin",
      NOW,
    )!;
    expect(none.amountLine).toBeNull();
    expect(JSON.stringify(none)).not.toMatch(/149/);
  });

  it("Current with a card expiring within 30 days: amber 'Card expires 10/26'", () => {
    const m = billingCardModel(
      view({
        billingState: "current",
        paymentMethodSummary: { brand: "visa", last4: "4242", expMonth: 10, expYear: 2026 },
      }),
      "admin",
      NOW,
    )!;
    expect(m.subLine).toBe("Card expires 10/26");
    expect(m.subTone).toBe("amber");
  });

  it("Payment due: info pill, '$X due by Oct 15', Pay $X + portal", () => {
    const m = billingCardModel(
      view({
        billingState: "due",
        outstandingTotal: 149,
        openInvoiceDueLabel: "Oct 15",
        payNowUrl: "https://pay.example/in_1",
      }),
      "admin",
      NOW,
    )!;
    expect(m.pill).toEqual({ label: "Payment due", tone: "info" });
    expect(m.amountLine).toBe("$149.00 due by Oct 15");
    expect(m.subLine).toBe("Growth plan, monthly");
    expect(m.pay).toEqual({ label: "Pay $149.00", url: "https://pay.example/in_1" });
  });

  it("Overdue: amber (never red) pill, '$X overdue since Oct 1'", () => {
    const m = billingCardModel(
      view({ billingState: "overdue", outstandingTotal: 149, openInvoiceDueLabel: "Oct 1" }),
      "admin",
      NOW,
    )!;
    expect(m.pill).toEqual({ label: "Overdue", tone: "warning" });
    expect(m.amountLine).toBe("$149.00 overdue since Oct 1");
    expect(m.pay?.label).toBe("Pay $149.00");
  });

  it("Processing: neutral pill, the 3-5 business days line, NO Pay, the portal stays", () => {
    const m = billingCardModel(
      view({ billingState: "processing", paymentProcessing: true, outstandingTotal: 149 }),
      "admin",
      NOW,
    )!;
    expect(m.pill).toEqual({ label: "Processing", tone: "neutral" });
    expect(m.amountLine).toBe("$149.00 payment processing — usually 3–5 business days");
    expect(m.pay).toBeNull();
    expect(m.portal).toBe(true);
  });

  it("Read-only: warning pill; Pay only when unpaid is the reason", () => {
    const unpaid = billingCardModel(
      view({
        status: "READ_ONLY",
        readOnlyReason: "payment_overdue",
        billingState: "overdue",
        outstandingTotal: 149,
      }),
      "admin",
      NOW,
    )!;
    expect(unpaid.pill).toEqual({ label: "Read-only", tone: "warning" });
    expect(unpaid.pay?.label).toBe("Pay $149.00");
    const cancelled = billingCardModel(
      view({ status: "READ_ONLY", readOnlyReason: "subscription_cancelled" }),
      "admin",
      NOW,
    )!;
    expect(cancelled.pay).toBeNull();
    expect(cancelled.portal).toBe(true);
  });

  it("Pay says what its link collects: one invoice's own amount, not the total of several", () => {
    const m = billingCardModel(
      view({
        billingState: "overdue",
        outstandingTotal: 298,
        payNowAmount: 149,
        payNowUrl: "https://pay.example/in_1",
        openInvoiceDueLabel: "Oct 1",
      }),
      "admin",
      NOW,
    )!;
    // every amount next to Pay equals what Pay collects: ONE invoice's $149.00, with the rest named underneath
    expect(m.amountLine).toBe("$149.00 overdue since Oct 1");
    expect(m.pay?.label).toBe("Pay $149.00");
    expect(m.totalLine).toBe("Total open: $298.00"); // the count is unknown on this older shape: just the total
  });

  it("two open invoices: the big number is what Pay collects, the total is a secondary line", () => {
    const m = billingCardModel(
      view({
        billingState: "overdue",
        outstandingTotal: 298,
        payNowAmount: 149,
        openInvoiceCount: 2,
        payNowUrl: "https://pay.example/in_1",
        openInvoiceDueLabel: "Oct 1",
      }),
      "admin",
      NOW,
    )!;
    expect(m.amountLine).toBe("$149.00 overdue since Oct 1");
    expect(m.pay?.label).toBe("Pay $149.00");
    expect(m.totalLine).toBe("Total open: $298.00 · 2 invoices");
  });

  it("one invoice settling and one payable: the total line says what is processing (never read as still to pay)", () => {
    const m = billingCardModel(
      view({
        billingState: "overdue",
        outstandingTotal: 298,
        payNowAmount: 149,
        openInvoiceCount: 2,
        settlingCount: 1,
        payNowUrl: "https://pay.example/in_2",
        openInvoiceDueLabel: "Oct 15",
      }),
      "admin",
      NOW,
    )!;
    expect(m.totalLine).toBe("Total open: $298.00 · 2 invoices (1 processing)");
  });

  it("one open invoice: no 'Total open' line (it would repeat the amount)", () => {
    const m = billingCardModel(
      view({
        billingState: "due",
        outstandingTotal: 149,
        payNowAmount: 149,
        openInvoiceCount: 1,
        openInvoiceDueLabel: "Oct 15",
      }),
      "admin",
      NOW,
    )!;
    expect(m.totalLine).toBeNull();
  });

  it("read-only while a payment is settling: Pay is hidden (never invite a double payment)", () => {
    const m = billingCardModel(
      view({
        status: "READ_ONLY",
        readOnlyReason: "payment_overdue",
        billingState: "processing",
        paymentProcessing: true,
        outstandingTotal: 149,
      }),
      "admin",
      NOW,
    )!;
    expect(m.state).toBe("read-only");
    expect(m.pay).toBeNull();
    expect(m.portal).toBe(true);
  });

  it("a zero total is never 'overdue': no amount line, no '$0.00' Pay", () => {
    const m = billingCardModel(
      view({
        status: "READ_ONLY",
        readOnlyReason: "payment_overdue",
        outstandingTotal: 0,
        billingState: "current",
      }),
      "admin",
      NOW,
    )!;
    expect(m.amountLine).toBeNull();
    expect(m.pay).toEqual({ label: "Pay now" });
  });

  it("precedence: read-only beats processing beats overdue", () => {
    const base = { billingState: "overdue" as const, paymentProcessing: true };
    expect(billingCardModel(view(base), "admin", NOW)!.state).toBe("processing");
    expect(billingCardModel(view({ ...base, status: "READ_ONLY" }), "admin", NOW)!.state).toBe(
      "read-only",
    );
  });

  it("an operator: the state and date, NO buttons, who to ask", () => {
    const m = billingCardModel(
      view({
        billingState: "overdue",
        openInvoiceDueLabel: "Oct 1",
        paymentMethodSummary: null,
        nextCharge: null,
      }),
      "staff",
      NOW,
    )!;
    expect(m.amountLine).toBe("Overdue since Oct 1");
    expect(m.pay).toBeNull();
    expect(m.portal).toBe(false);
    expect(m.contact).toEqual({ email: "dana@example.test" }); // never the admin's username
  });

  it("a missing field hides its line: no amount, no label, no 'undefined', no dash", () => {
    const m = billingCardModel(view({ billingState: "overdue" }), "admin", NOW)!;
    expect(m.amountLine).toBeNull();
    expect(m.pay).toEqual({ label: "Pay now" });
    expect(JSON.stringify(m)).not.toMatch(/undefined|null null|—\s*$/);
  });

  it("the server could not say: no state, no card (never 'Current')", () => {
    expect(billingCardModel(view({}), "admin", NOW)).toBeNull();
  });

  it("buyers and drivers get no billing card", () => {
    expect(billingCardModel(view({ billingState: "current" }), null, NOW)).toBeNull();
  });
});
