/**
 * AUTOPAY-1 W1 (items 2-3): the shell's billing slot for a trial past its end (still TRIAL, so not the read-only banner),
 * and the read-only banner's action, both from the server's Pay now verdict (`selfPay.eligible`).
 */
import * as React from "react";
import userEvent from "@testing-library/user-event";
import type { PaymentDueView, SelfPayView, SubscriptionView } from "@routeflow/types";
import { renderWithProviders, screen, within } from "@/test-utils/render";
import { BillingShellBanner } from "./BillingShellBanner";
import { ReadOnlyBanner } from "./ReadOnlyBanner";

let mockDue: PaymentDueView | undefined;
const mockCheckout = jest.fn();
jest.mock("@/lib/api/payment-due", () => ({
  usePaymentDue: () => ({ data: mockDue }),
  usePayPaymentDue: () => ({ mutate: jest.fn(), isPending: false }),
}));
jest.mock("@/lib/api/billing", () => ({
  ...jest.requireActual("@/lib/api/billing"),
  useBillingPortal: () => ({ mutate: jest.fn(), isPending: false }),
  useCreateCheckout: () => ({ mutate: mockCheckout, isPending: false }),
}));
let mockPath = "/orders";
jest.mock("next/navigation", () => ({
  ...jest.requireActual("next/navigation"),
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  usePathname: () => mockPath,
  useSearchParams: () => new URLSearchParams(""),
}));
jest.mock("@/lib/tenant-timezone", () => ({
  useTenantTimeZoneQuery: () => ({ zone: "America/New_York", isError: false, retry: jest.fn() }),
}));
jest.mock("@/lib/counter-cart-signal", () => ({ guardCounterLeave: () => false }));

const SELF_PAY: SelfPayView = {
  eligible: true,
  reason: "trial_expired",
  planKey: "TEAM",
  planName: "Team",
  monthly: 149,
  addons: [],
  checkoutLines: [{ name: "Team", quantity: 1, monthly: 149 }],
  checkoutTotal: 149,
  firstFullChargeAt: "2027-01-01T12:00:00.000Z",
};
/** What the server sends a non-admin for an eligible business (S5): masked, with the business's reason. */
const STAFF_PAY: SelfPayView = {
  ...SELF_PAY,
  eligible: false,
  reason: "not_admin",
  offerReason: "trial_expired",
};
const view = (over: Partial<SubscriptionView> = {}): SubscriptionView => ({
  planKey: "TEAM",
  planName: "Team",
  status: "TRIAL",
  cycle: "MONTHLY",
  monthlyPrice: 149,
  annualPrice: null,
  isCustom: false,
  renewalAt: null,
  cancelAtPeriodEnd: false,
  downgradeToPlanKey: null,
  downgradeEffectiveAt: null,
  trialEndsAt: "2026-11-20T12:00:00.000Z",
  addons: [],
  paymentRequired: false,
  selfPay: SELF_PAY,
  ...over,
});

beforeEach(() => {
  jest.clearAllMocks();
  mockDue = undefined;
  mockPath = "/orders";
  window.localStorage.clear();
  window.sessionStorage.clear();
});

describe("W1.2 the trial-ended strip in the shell", () => {
  it("an admin sees the strip and Pay now opens the confirm with the server's terms", async () => {
    renderWithProviders(<BillingShellBanner scope="acme" view={view()} userRole="TENANT_ADMIN" />);
    const strip = screen.getByTestId("subscription-strip");
    expect(strip).toHaveAttribute("data-state", "trial-ended");
    expect(
      within(strip).getByText("Your trial has ended. Pay to keep using RouteFlow."),
    ).toBeInTheDocument();
    await userEvent.click(within(strip).getByRole("button", { name: "Pay now" }));
    expect(await screen.findByText("Team is $149.00 a month.")).toBeInTheDocument();
    expect(mockCheckout).not.toHaveBeenCalled();
  });

  it("on the Billing page (its own Pay now) the strip says the sentence with no second Pay now", () => {
    mockPath = "/settings/billing";
    renderWithProviders(<BillingShellBanner scope="acme" view={view()} userRole="TENANT_ADMIN" />);
    const strip = screen.getByTestId("subscription-strip");
    expect(within(strip).getByText(/^Your trial has ended\./)).toBeInTheDocument();
    expect(within(strip).queryByRole("button")).toBeNull();
  });

  it("staff (the server's not_admin view) read the S6 ask line, with no control", () => {
    renderWithProviders(
      <BillingShellBanner scope="acme" view={view({ selfPay: STAFF_PAY })} userRole="OPERATOR" />,
    );
    const strip = screen.getByTestId("subscription-strip");
    expect(
      within(strip).getByText("Your trial has ended. Ask your account admin to pay."),
    ).toBeInTheDocument();
    expect(within(strip).queryByRole("button")).toBeNull();
  });

  it("S8: on the Billing page, a READ_ONLY admin offered Pay now gets no Pay now and no Choose a plan from the shell", () => {
    mockPath = "/settings/billing";
    renderWithProviders(
      <BillingShellBanner
        scope="acme"
        view={view({ status: "READ_ONLY", readOnlyReason: "trial_expired" })}
        userRole="TENANT_ADMIN"
      />,
    );
    expect(screen.queryByRole("button", { name: "Pay now" })).toBeNull();
    expect(screen.queryByRole("link", { name: /choose a plan/i })).toBeNull();
  });

  it("a TRIAL with no eligible selfPay shows nothing (never the browser's clock)", () => {
    const { container } = renderWithProviders(
      <BillingShellBanner
        scope="acme"
        view={view({ selfPay: undefined })}
        userRole="TENANT_ADMIN"
      />,
    );
    expect(screen.queryByTestId("subscription-strip")).toBeNull();
    expect(container.textContent).toBe("");
  });

  it("precedence: a payable catch-up shows its own banner, and the trial-ended strip does not", () => {
    mockDue = {
      due: true,
      pastDue: true,
      amountCents: 10_000,
      periodLabel: "October 2026",
      periodStart: "2026-10-01T00:00:00.000Z",
      cardNeeded: false,
      chargeStartsOn: null,
      cardBy: null,
    };
    renderWithProviders(<BillingShellBanner scope="acme" view={view()} userRole="TENANT_ADMIN" />);
    expect(screen.getByTestId("payment-due-banner")).toBeInTheDocument();
    expect(screen.queryByTestId("subscription-strip")).toBeNull();
  });
});

describe("W1.1 the read-only banner's action follows payNowOffer", () => {
  const locked = (selfPay?: SelfPayView) => (
    <ReadOnlyBanner status="READ_ONLY" readOnlyReason="trial_cancelled" selfPay={selfPay} isAdmin />
  );

  it("a cancelled trial the server offers Pay now: the admin's action is Pay now, not Billing", async () => {
    renderWithProviders(locked(SELF_PAY));
    expect(screen.queryByRole("link", { name: "Billing" })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Pay now" }));
    expect(await screen.findByTestId("pay-now-confirm")).toBeInTheDocument();
  });

  it("staff are told to ask their admin", () => {
    renderWithProviders(
      <ReadOnlyBanner
        status="READ_ONLY"
        readOnlyReason="trial_expired"
        selfPay={STAFF_PAY}
        isAdmin={false}
      />,
    );
    expect(screen.getByTestId("read-only-ask-admin")).toHaveTextContent(
      "Ask your account admin to pay.",
    );
    expect(screen.queryByRole("button", { name: "Pay now" })).toBeNull();
  });

  it("no eligible selfPay: today's action stays (Choose a plan for an expired trial)", () => {
    renderWithProviders(
      <ReadOnlyBanner
        status="READ_ONLY"
        readOnlyReason="trial_expired"
        selfPay={{ ...SELF_PAY, eligible: false }}
        isAdmin
      />,
    );
    expect(screen.getByRole("link", { name: "Choose a plan" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Pay now" })).toBeNull();
  });
});
