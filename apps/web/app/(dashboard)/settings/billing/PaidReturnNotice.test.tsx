import * as React from "react";
import userEvent from "@testing-library/user-event";
import { renderWithProviders, screen } from "@/test-utils/render";
import { PaidReturnNotice } from "./PaidReturnNotice";

let mockQuery = "";
let mockSub: Record<string, unknown> | undefined;
let lastOpts: { refetchInterval?: (q: { state: { data?: unknown } }) => number | false } = {};
const mockFinish = jest.fn();
jest.mock("@/lib/api/billing", () => ({
  useFinishCheckout: () => ({ mutate: mockFinish }),
  useSubscription: (opts: typeof lastOpts) => {
    lastOpts = opts;
    return { data: mockSub };
  },
}));
jest.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(mockQuery),
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
}));

describe("PaidReturnNotice", () => {
  beforeEach(() => {
    mockSub = undefined;
    mockFinish.mockClear();
  });

  // W-2917: the return itself applies the payment; it never waits for Stripe's message.
  it.each([
    ["checkout=success", 1],
    ["paid=1", 1],
    ["checkout=cancelled", 0],
    ["", 0],
  ])("return '%s' asks the server to finish the checkout %i time(s)", (query, times) => {
    mockQuery = query;
    const { rerender } = renderWithProviders(<PaidReturnNotice />);
    rerender(<PaidReturnNotice />);
    expect(mockFinish).toHaveBeenCalledTimes(times);
  });

  // SA-1139: the API returns /settings/billing?checkout=success; it reads exactly like ?paid=1.
  it("?checkout=success shows the same payment notice and polls like ?paid=1", () => {
    mockQuery = "checkout=success";
    mockSub = { billingState: "processing", paymentProcessing: true };
    renderWithProviders(<PaidReturnNotice />);
    expect(screen.getByRole("status")).toHaveTextContent(
      "Your payment is processing. Your bank hasn't cleared it yet.",
    );
    expect(lastOpts.refetchInterval?.({ state: { data: mockSub } })).toBe(15_000);
  });

  // SA-1139 fix round 1: trialEndsAt is the app sign-up trial and is never cleared on activation, so the web
  // must not guess "first payment on <date>" from it. The wording comes from the outcome and the card flag only.
  it.each(["checkout=success", "paid=1"])(
    "%s with a future trialEndsAt and a paid outcome still says Payment received",
    (query) => {
      mockQuery = query;
      mockSub = { billingState: "current", trialEndsAt: "2099-11-01T05:00:00.000Z" };
      renderWithProviders(<PaidReturnNotice />);
      const note = screen.getByRole("status");
      expect(note).toHaveTextContent("Payment received.");
      expect(note).not.toHaveTextContent("first payment");
    },
  );

  it("?checkout=cancelled is dismissible", async () => {
    mockQuery = "checkout=cancelled";
    renderWithProviders(<PaidReturnNotice />);
    await userEvent.click(screen.getByRole("button", { name: "OK" }));
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("?checkout=cancelled shows one neutral line, no error", () => {
    mockQuery = "checkout=cancelled";
    renderWithProviders(<PaidReturnNotice />);
    const note = screen.getByRole("status");
    expect(note).toHaveTextContent("No payment was made.");
    expect(note).not.toHaveTextContent(/received|processing|didn't go through/i);
    expect(lastOpts.refetchInterval?.({ state: { data: undefined } })).toBe(false);
  });

  it("a bank debit still processing reads as processing, never received (B1256)", () => {
    mockQuery = "paid=1";
    mockSub = { billingState: "processing", paymentProcessing: true };
    renderWithProviders(<PaidReturnNotice />);
    const note = screen.getByRole("status");
    expect(note).toHaveTextContent("Your payment is processing. Your bank hasn't cleared it yet.");
    expect(note).not.toHaveTextContent("received");
  });

  it("a settled account (nothing owed) says Payment received", () => {
    mockQuery = "paid=1";
    mockSub = { billingState: "current" };
    renderWithProviders(<PaidReturnNotice />);
    expect(screen.getByRole("status")).toHaveTextContent("Payment received.");
  });

  it("a failed payment uses the existing fixed failure copy", () => {
    mockQuery = "paid=1";
    mockSub = { billingState: "overdue", pastDueInvoiceId: "in_1" };
    renderWithProviders(<PaidReturnNotice />);
    const note = screen.getByRole("status");
    expect(note).toHaveTextContent("Your last payment didn't go through.");
    expect(note).not.toHaveTextContent("received");
  });

  it("loading or unknown state is neutral: no claim either way", () => {
    mockQuery = "paid=1";
    for (const sub of [undefined, {}, { billingState: "due" }]) {
      mockSub = sub;
      const { unmount } = renderWithProviders(<PaidReturnNotice />);
      const note = screen.getByRole("status");
      expect(note).toHaveTextContent("Checking your payment. This can take a few minutes.");
      expect(note).not.toHaveTextContent("received");
      unmount();
    }
  });

  it("?paid=1&card=1 (a card add, nothing charged) never says 'Payment received'", () => {
    mockQuery = "paid=1&card=1";
    mockSub = { billingState: "current" };
    renderWithProviders(<PaidReturnNotice />);
    const note = screen.getByRole("status");
    expect(note).toHaveTextContent("Card added. It can take a few minutes to confirm.");
    expect(note).not.toHaveTextContent("Payment received");
  });

  it("can be dismissed", async () => {
    mockQuery = "paid=1";
    mockSub = { billingState: "current" };
    renderWithProviders(<PaidReturnNotice />);
    await userEvent.click(screen.getByRole("button", { name: "OK" }));
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("no param, or any other value: nothing", () => {
    for (const q of ["", "paid=0", "checkout=other"]) {
      mockQuery = q;
      const { container, unmount } = renderWithProviders(<PaidReturnNotice />);
      expect(container.textContent).toBe("");
      unmount();
    }
  });

  describe("refetch interval (706)", () => {
    const poll = (data: unknown) => lastOpts.refetchInterval?.({ state: { data } });

    it("never polls without ?paid=1, even while the state is unknown", () => {
      mockQuery = "";
      renderWithProviders(<PaidReturnNotice />);
      expect(poll(undefined)).toBe(false);
      expect(poll({ billingState: "due" })).toBe(false);
    });

    it("polls every 15 s on ?paid=1 while processing or unknown", () => {
      mockQuery = "paid=1";
      renderWithProviders(<PaidReturnNotice />);
      expect(poll({ billingState: "processing", paymentProcessing: true })).toBe(15_000);
      expect(poll(undefined)).toBe(15_000);
    });

    it("stops once settled", () => {
      mockQuery = "paid=1";
      renderWithProviders(<PaidReturnNotice />);
      expect(poll({ billingState: "current" })).toBe(false);
    });

    it("gives up after the cap (5 min) so an unknown state cannot poll forever", () => {
      mockQuery = "paid=1";
      const now = jest.spyOn(Date, "now");
      now.mockReturnValue(1_000_000);
      renderWithProviders(<PaidReturnNotice />);
      expect(poll(undefined)).toBe(15_000);
      now.mockReturnValue(1_000_000 + 5 * 60_000 + 1);
      expect(poll(undefined)).toBe(false);
      now.mockRestore();
    });

    it("card add (&card=1) does not poll", () => {
      mockQuery = "paid=1&card=1";
      renderWithProviders(<PaidReturnNotice />);
      expect(poll({ billingState: "processing" })).toBe(false);
    });
  });

  // SA-1154: the embedded form returns with a same-route push, so the notice is NOT remounted by navigation. It is keyed
  // on the return query so each return starts fresh (its 5-minute window and its dismissal).
  describe("a new return on a page that stayed open starts fresh (SA-1154)", () => {
    const poll = (data: unknown) => lastOpts.refetchInterval?.({ state: { data } });

    it("a page open for more than 5 minutes polls again when ?checkout=success arrives", () => {
      mockQuery = "";
      const now = jest.spyOn(Date, "now");
      try {
        now.mockReturnValue(1_000_000);
        const { rerender } = renderWithProviders(<PaidReturnNotice />);
        now.mockReturnValue(1_000_000 + 6 * 60_000); // the Billing page sat open for six minutes
        mockQuery = "checkout=success"; // the embedded form completes: router.push on the same route
        rerender(<PaidReturnNotice />);
        expect(poll(undefined)).toBe(15_000);
      } finally {
        now.mockRestore();
      }
    });

    it("a notice that was dismissed shows again for the next return", async () => {
      mockQuery = "paid=1";
      mockSub = { billingState: "current" };
      const { rerender } = renderWithProviders(<PaidReturnNotice />);
      await userEvent.click(screen.getByRole("button", { name: "OK" }));
      expect(screen.queryByRole("status")).toBeNull();
      mockQuery = "checkout=success";
      rerender(<PaidReturnNotice />);
      expect(screen.getByRole("status")).toHaveTextContent("Payment received.");
    });

    it("the same query re-rendered is the same return: the clock is not reset", () => {
      mockQuery = "paid=1";
      const now = jest.spyOn(Date, "now");
      try {
        now.mockReturnValue(1_000_000);
        const { rerender } = renderWithProviders(<PaidReturnNotice />);
        now.mockReturnValue(1_000_000 + 6 * 60_000);
        rerender(<PaidReturnNotice />);
        expect(poll(undefined)).toBe(false);
      } finally {
        now.mockRestore();
      }
    });
  });
});

it.each(["paid=1&card=1", "checkout=success"])(
  "W-3011: back from Stripe (%s) and still TRIAL says what it is finishing, and keeps asking",
  (query) => {
    mockQuery = query;
    mockSub = { status: "TRIAL", billingState: "current" };
    renderWithProviders(<PaidReturnNotice />);
    // a card only, or money taken: the return address already says which
    expect(screen.getByRole("status")).toHaveTextContent(
      query.includes("card=1") ? "Saving your card..." : "Finishing your payment...",
    );
    expect(document.querySelector(".lucide-clock")).not.toBeNull();
    expect(lastOpts.refetchInterval?.({ state: { data: mockSub } })).toBe(15_000);
  },
);
