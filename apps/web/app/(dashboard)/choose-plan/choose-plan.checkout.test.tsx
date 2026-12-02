/**
 * AUTOPAY-1 PR-W2: card-first ON, a business with no card subscription picks a plan. The page follows the quote's
 * `change.action === "CHECKOUT"`: it prints the server's terms (never the catalog subtotal, never dueToday or renewal),
 * posts `{ planKey, shown }` to the checkout, and never subscribes. The checkout is monthly only.
 */
import * as React from "react";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { API_ERROR_CODES } from "@routeflow/types";
import { handleMutationError } from "@/lib/mutation-error-toast";
import ChoosePlanPage from "./page";

const mockToast = jest.fn();
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: mockToast }),
}));
jest.mock("@tanstack/react-query", () => ({
  ...jest.requireActual("@tanstack/react-query"),
  useQueryClient: () => ({ invalidateQueries: jest.fn() }),
}));
jest.mock("@/lib/tenant-timezone", () => ({
  useTenantTimeZoneQuery: () => ({ zone: "America/Chicago", isError: false }),
}));

const plan = (
  planKey: string,
  name: string,
  sortOrder: number,
  monthly: number,
  annual: number,
) => ({
  planKey,
  name,
  monthlyPrice: monthly,
  annualPrice: annual, // a literal: only the allow-listed files derive a yearly price (row 280 pin)
  isCustom: false,
  seatsIncluded: 5,
  routesConcurrent: 2,
  scansIncluded: 100,
  msgsIncluded: 0,
  featureFlags: [],
  sortOrder,
});

const FIRST = "2027-01-01T06:00:00.000Z"; // midnight Jan 1 in Chicago; Dec 31 in no other zone used here
const checkoutQuote = (planKey: string, cycle: "MONTHLY" | "ANNUAL", monthly = 99) => ({
  planKey,
  planName: planKey === "CORE" ? "Core" : "Starter",
  cycle,
  isCustom: false,
  lines: [{ key: "base", name: "Core", quantity: 1, cyclePrice: 79, included: false }],
  subtotalMonthly: 79,
  dueToday: 79,
  annualSaving: 0,
  renewalAt: "2026-12-15T00:00:00.000Z",
  change: {
    action: "CHECKOUT",
    proratedNow: 12.34,
    effectiveAt: null,
    keepsRenewalAt: null,
    seatAckRequired: false,
    monthly,
    // W2 fix round: every line the session bills (here the plan line only) and their total
    checkoutLines: [{ name: planKey === "CORE" ? "Core" : "Starter", quantity: 1, monthly }],
    checkoutTotal: monthly,
    firstChargeAt: FIRST,
  },
});

/** The lines the default CHECKOUT quote lists (the plan line only), sent back verbatim in `shown`. */
const CORE_LINES = [{ name: "Core", quantity: 1, monthly: 99 }];

const mockQuote = jest.fn();
const mockSubscribe = jest.fn();
const mockCheckout = jest.fn();
jest.mock("@/lib/api/billing", () => ({
  ...jest.requireActual("@/lib/api/billing"),
  usePlans: () => ({
    isLoading: false,
    data: { plans: [plan("CORE", "Core", 1, 79, 790)], annualCheckout: true },
  }),
  useRecommendation: () => ({ data: { currentPlanKey: "STARTER", recommendedPlanKey: "CORE" } }),
  useSubscription: () => ({ data: { planKey: "STARTER", status: "TRIAL", renewalAt: null } }),
  useQuote: () => ({ mutate: (...a: unknown[]) => mockQuote(...a), isPending: false }),
  useSubscribe: () => ({ mutate: (...a: unknown[]) => mockSubscribe(...a), isPending: false }),
  useUpgrade: () => ({ mutate: jest.fn(), isPending: false }),
  useDowngrade: () => ({ mutate: jest.fn(), isPending: false }),
  useResumeSubscription: () => ({ mutate: jest.fn(), isPending: false }),
  useCreateCheckout: () => ({ mutate: (...a: unknown[]) => mockCheckout(...a), isPending: false }),
}));

/** The quote mock answers with the CHECKOUT quote for whatever cycle it was asked for. */
function answerQuotes(monthly = 99) {
  mockQuote.mockImplementation(
    (
      body: { planKey: string; cycle: "MONTHLY" | "ANNUAL" },
      h: { onSuccess: (q: unknown) => void },
    ) => h.onSuccess(checkoutQuote(body.planKey, body.cycle, monthly)),
  );
}

beforeEach(() => {
  jest.clearAllMocks();
  answerQuotes();
});

const pickCore = () => fireEvent.click(screen.getByRole("button", { name: "Choose" }));

describe("AUTOPAY-1 W2: choose a plan and pay", () => {
  it("W2.2: the confirm prints the checkout's own monthly and first charge day, never the catalog or today's figures", () => {
    render(<ChoosePlanPage />);
    pickCore();
    // the plan grid shows its own catalog price; the confirm box is where only the checkout's figure may appear
    const box = within(
      screen.getByRole("button", { name: "Continue to payment" }).closest("div.p-5") as HTMLElement,
    );
    expect(box.getByText(/\$99\.00/)).toBeInTheDocument();
    expect(box.getByText("Core is $99.00 a month.")).toBeInTheDocument();
    expect(
      box.getByText(
        "Today you pay only for the days until January 1, 2027. Your first full month is charged on January 1, 2027.",
      ),
    ).toBeInTheDocument();
    expect(
      box.getByText("You'll add your card on the next screen, in Stripe's secure checkout."),
    ).toBeInTheDocument();
    expect(box.queryByText(/\$79/)).toBeNull(); // subtotalMonthly / the line's cyclePrice
    expect(screen.queryByText(/\$12\.34/)).toBeNull(); // proratedNow
    expect(screen.queryByText("Due today")).toBeNull();
    expect(screen.queryByText(/Renews/)).toBeNull();
    expect(screen.getByRole("button", { name: "Continue to payment" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Not now" })).toBeInTheDocument();
  });

  it("W2 fix round: the confirm lists every line the checkout bills, a trial's add-on too", () => {
    mockQuote.mockImplementation(
      (
        body: { planKey: string; cycle: "MONTHLY" | "ANNUAL" },
        h: { onSuccess: (q: unknown) => void },
      ) => {
        const q = checkoutQuote(body.planKey, body.cycle, 99);
        h.onSuccess({
          ...q,
          change: {
            ...q.change,
            checkoutLines: [
              { name: "Core", quantity: 1, monthly: 99 },
              { name: "Forecasting", quantity: 2, monthly: 50 },
            ],
            checkoutTotal: 149,
          },
        });
      },
    );
    render(<ChoosePlanPage />);
    pickCore();
    const box = within(
      screen.getByRole("button", { name: "Continue to payment" }).closest("div.p-5") as HTMLElement,
    );
    expect(box.getByText("Core is $99.00 a month.")).toBeInTheDocument();
    expect(box.getByText("Forecasting (2) is $50.00 a month.")).toBeInTheDocument();
    expect(box.getByText("In all, $149.00 a month.")).toBeInTheDocument();
  });

  it("W2.1b: Continue to payment posts {planKey, shown} to the checkout and never subscribes", () => {
    render(<ChoosePlanPage />);
    pickCore();
    fireEvent.click(screen.getByRole("button", { name: "Continue to payment" }));
    expect(mockCheckout).toHaveBeenCalledWith(
      {
        planKey: "CORE",
        shown: { monthly: 99, firstFullChargeAt: FIRST, checkoutLines: CORE_LINES },
      },
      expect.any(Object),
    );
    expect(mockSubscribe).not.toHaveBeenCalled();
  });

  it("Not now closes the confirm and posts nothing", () => {
    render(<ChoosePlanPage />);
    pickCore();
    fireEvent.click(screen.getByRole("button", { name: "Not now" }));
    expect(screen.queryByRole("button", { name: "Continue to payment" })).toBeNull();
    expect(mockCheckout).not.toHaveBeenCalled();
    expect(mockSubscribe).not.toHaveBeenCalled();
  });

  it("W2.10: with ANNUAL selected, a CHECKOUT quote re-quotes MONTHLY, hides the toggle, and nothing annual is sent or printed", () => {
    render(<ChoosePlanPage />);
    fireEvent.click(screen.getByRole("button", { name: "Annual" }));
    pickCore();
    const cycles = mockQuote.mock.calls.map((c) => c[0].cycle);
    expect(cycles[0]).toBe("ANNUAL");
    expect(cycles[cycles.length - 1]).toBe("MONTHLY");
    expect(screen.queryByRole("button", { name: "Annual" })).toBeNull();
    expect(screen.queryByText(/\/yr|\$790/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Continue to payment" }));
    const body = mockCheckout.mock.calls[0][0];
    expect(body).toEqual({
      planKey: "CORE",
      shown: { monthly: 99, firstFullChargeAt: FIRST, checkoutLines: CORE_LINES },
    });
    expect(mockSubscribe).not.toHaveBeenCalled();
  });

  it("W2.10: a yearly CHECKOUT quote is never left to commit, even when the Monthly re-quote fails", () => {
    mockQuote.mockImplementation(
      (
        body: { planKey: string; cycle: "MONTHLY" | "ANNUAL" },
        h: { onSuccess: (q: unknown) => void; onError: (e: unknown) => void },
      ) =>
        body.cycle === "ANNUAL"
          ? h.onSuccess(checkoutQuote(body.planKey, "ANNUAL"))
          : h.onError({ response: { status: 503, data: {} } }),
    );
    render(<ChoosePlanPage />);
    fireEvent.click(screen.getByRole("button", { name: "Annual" }));
    pickCore();
    expect(screen.queryByRole("button", { name: "Continue to payment" })).toBeNull();
    expect(mockCheckout).not.toHaveBeenCalled();
    expect(mockSubscribe).not.toHaveBeenCalled();
  });

  it("W2.8: 409 PAYMENT_TERMS_CHANGED re-quotes and shows the new figure; no redirect", () => {
    const before = window.location.href;
    render(<ChoosePlanPage />);
    pickCore();
    const asked = mockQuote.mock.calls.length;
    answerQuotes(109);
    fireEvent.click(screen.getByRole("button", { name: "Continue to payment" }));
    const handlers = mockCheckout.mock.calls[0][1];
    act(() =>
      handlers.onError({
        response: { status: 409, data: { code: API_ERROR_CODES.PAYMENT_TERMS_CHANGED } },
      }),
    );
    expect(mockQuote.mock.calls.length).toBe(asked + 1);
    expect(mockQuote.mock.calls[asked][0]).toEqual({ planKey: "CORE", cycle: "MONTHLY" });
    expect(screen.getAllByText(/\$109\.00/).length).toBeGreaterThan(0);
    expect(screen.queryByText(/\$99\.00/)).toBeNull();
    expect(window.location.href).toBe(before); // stays on the page: no redirect
  });

  it("W2.5: a checkout refused in the window before the 1st says when it reopens, from retryAt", () => {
    render(<ChoosePlanPage />);
    pickCore();
    fireEvent.click(screen.getByRole("button", { name: "Continue to payment" }));
    const at = new Date("2026-12-01T05:31:00.000Z");
    act(() =>
      mockCheckout.mock.calls[0][1].onError({
        response: {
          status: 409,
          data: {
            code: API_ERROR_CODES.CHECKOUT_ANCHOR_WINDOW,
            retryAt: at.toISOString(),
            message: "raw",
          },
        },
      }),
    );
    expect(mockToast).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Checkout isn't open yet",
        description: `Checkout reopens at ${at.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}. Try again then.`,
      }),
    );
  });

  it("W2.6: a refused quote leaves no figure, date or pay button behind, and the app's toast words it", () => {
    const refusal = {
      response: { status: 403, data: { reason: "not_reinstatable", message: "raw server words" } },
    };
    mockQuote.mockImplementation((_b: unknown, h: { onError: (e: unknown) => void }) =>
      h.onError(refusal),
    );
    render(<ChoosePlanPage />);
    pickCore();
    expect(screen.queryByRole("button", { name: "Continue to payment" })).toBeNull();
    expect(screen.queryByText(/$99/)).toBeNull();
    expect(screen.queryByText(/January 1, 2027/)).toBeNull();
    // useQuote keeps the app-wide error toast (no localErrorToast), so the refusal is never silent
    const toast = jest.fn();
    handleMutationError(refusal, { meta: undefined }, toast, { push: jest.fn() });
    expect(toast).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(toast.mock.calls[0])).not.toContain("raw server words");
  });
  it("W2.12: a 503 CARD_FIRST_UNAVAILABLE quote shows its sentence and no figure", () => {
    const unavailable = {
      response: {
        status: 503,
        data: { code: API_ERROR_CODES.CARD_FIRST_UNAVAILABLE, message: "raw" },
      },
    };
    mockQuote.mockImplementation((_b: unknown, h: { onError: (e: unknown) => void }) =>
      h.onError(unavailable),
    );
    render(<ChoosePlanPage />);
    pickCore();
    expect(screen.queryByRole("button", { name: "Continue to payment" })).toBeNull();
    expect(screen.queryByText(/$99/)).toBeNull();
    const toast = jest.fn();
    handleMutationError(unavailable, { meta: undefined }, toast, { push: jest.fn() });
    expect(JSON.stringify(toast.mock.calls[0])).toContain(
      "Couldn't change your plan right now. Nothing was changed. Try again in a moment.",
    );
  });
});
