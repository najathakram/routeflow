import * as React from "react";
import { renderWithProviders, screen } from "@/test-utils/render";
import { StalePaymentLinkNotice } from "./StalePaymentLinkNotice";

let mockQuery = "";
let mockStatus: { state: string } | undefined;
let statusEnabled: boolean | undefined;
jest.mock("@/lib/api/billing", () => ({
  useBillingStatus: (o?: { enabled?: boolean }) => {
    statusEnabled = o?.enabled;
    return { data: mockStatus };
  },
}));
jest.mock("next/navigation", () => ({ useSearchParams: () => new URLSearchParams(mockQuery) }));

const PAID_UP = "You're all paid up. Nothing is due right now.";
// the real server shape (BillingStatusView): state, amount, dueOn, action
const status = (state: string) => ({ state, amount: null, dueOn: null, action: null });

describe("StalePaymentLinkNotice (W-1812)", () => {
  beforeEach(() => {
    mockQuery = "from=payment-notice";
    mockStatus = status("paid_up");
    statusEnabled = undefined;
  });

  it("says all paid up when the notice link is opened and the server says paid_up", () => {
    renderWithProviders(<StalePaymentLinkNotice />);
    expect(screen.getByRole("status")).toHaveTextContent(PAID_UP);
  });

  it("says nothing without from=payment-notice, and does not read the status", () => {
    mockQuery = "";
    renderWithProviders(<StalePaymentLinkNotice />);
    expect(screen.queryByText(PAID_UP)).toBeNull();
    expect(statusEnabled).toBe(false);
  });

  it.each(["due", "failed", "read_only", "processing", "trial", "trial_ended", "none"])(
    "says nothing while the server state is %s",
    (state) => {
      mockStatus = status(state);
      renderWithProviders(<StalePaymentLinkNotice />);
      expect(screen.queryByText(PAID_UP)).toBeNull();
    },
  );

  it("says nothing while the status has not answered", () => {
    mockStatus = undefined;
    renderWithProviders(<StalePaymentLinkNotice />);
    expect(screen.queryByText(PAID_UP)).toBeNull();
  });
});
