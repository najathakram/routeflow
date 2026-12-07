import * as React from "react";
import { renderWithProviders, screen } from "@/test-utils/render";
import { StalePaymentLinkNotice } from "./StalePaymentLinkNotice";

let mockQuery = "";
let mockSub: Record<string, unknown> | undefined;
let mockDue: Record<string, unknown> | undefined;
let dueEnabled: boolean | undefined;
jest.mock("@/lib/api/billing", () => ({ useSubscription: () => ({ data: mockSub }) }));
jest.mock("@/lib/api/payment-due", () => ({
  usePaymentDue: (o?: { enabled?: boolean }) => {
    dueEnabled = o?.enabled;
    return { data: mockDue };
  },
}));
jest.mock("next/navigation", () => ({ useSearchParams: () => new URLSearchParams(mockQuery) }));

const PAID_UP = "You're all paid up. Nothing is due right now.";

describe("StalePaymentLinkNotice (W-1812)", () => {
  beforeEach(() => {
    mockQuery = "from=payment-notice";
    mockSub = { billingState: "current", pastDueInvoiceId: null };
    mockDue = { due: false, cardNeeded: false, amountCents: 0 };
    dueEnabled = undefined;
  });

  it("says all paid up when the notice link is opened and nothing is due", () => {
    renderWithProviders(<StalePaymentLinkNotice />);
    expect(screen.getByRole("status")).toHaveTextContent(PAID_UP);
  });

  it("says nothing without from=payment-notice, and does not read the payment-due view", () => {
    mockQuery = "";
    renderWithProviders(<StalePaymentLinkNotice />);
    expect(screen.queryByRole("status")).toBeNull();
    expect(dueEnabled).toBe(false);
  });

  it.each([
    ["a payment is due", { due: true, cardNeeded: false, amountCents: 5000 }, undefined],
    ["a card is needed", { due: false, cardNeeded: true, amountCents: 0 }, undefined],
    ["the read has not answered", undefined, undefined],
    [
      "a subscription invoice is past due",
      undefined,
      { billingState: "overdue", pastDueInvoiceId: "in_1" },
    ],
    [
      "a payment is still processing",
      { due: false, cardNeeded: false },
      { billingState: "processing", paymentProcessing: true },
    ],
  ])("says nothing while %s", (_n, due, sub) => {
    mockDue = due as typeof mockDue;
    if (sub) mockSub = sub;
    if (!due && !sub) mockDue = undefined;
    renderWithProviders(<StalePaymentLinkNotice />);
    expect(screen.queryByText(PAID_UP)).toBeNull();
  });
});
