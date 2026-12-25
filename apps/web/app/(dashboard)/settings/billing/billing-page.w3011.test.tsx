/** W-3011: the Billing page says what is true right after something changed. */
import * as React from "react";
import userEvent from "@testing-library/user-event";
import type { PaymentDueView } from "@routeflow/types";
import { act, renderWithProviders, screen, within } from "@/test-utils/render";
import type { SubscriptionView } from "@/lib/api/billing";
import { paymentDueCopy } from "@/lib/payment-due";
import BillingSettingsPage from "./page";

let mockSearch = "";
jest.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(mockSearch),
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
}));
jest.mock("@/lib/tenant-timezone", () => ({
  useTenantTimeZoneQuery: () => ({ zone: "America/Chicago", isError: false }),
}));
let mockDue: Partial<PaymentDueView> | undefined;
jest.mock("@/lib/api/payment-due", () => ({
  ...jest.requireActual("@/lib/api/payment-due"),
  usePaymentDue: () => ({ data: mockDue }),
}));
let mockView: SubscriptionView;
jest.mock("@/lib/api/billing", () => {
  const idle = { mutate: jest.fn(), isPending: false };
  return {
    ...jest.requireActual("@/lib/api/billing"),
    useFinishCheckout: () => idle,
    useBillingStatus: () => ({ data: undefined }),
    useSubscription: () => ({ data: mockView, isLoading: false, isError: false }),
    useUsage: () => ({ data: [], isLoading: false }),
    usePlans: () => ({
      data: { plans: [], addons: [{ sku: "MSRP", name: "Price tags", monthlyPrice: 20 }] },
      isLoading: false,
    }),
    useCancelSubscription: () => idle,
    useResumeSubscription: () => idle,
    useEnableAddon: () => idle,
    useDisableAddon: () => idle,
    useProrationPreview: () => ({
      data: {
        monthly: 20,
        proratedToday: 20,
        daysRemaining: 31,
        daysInCycle: 31,
        billing: "STRIPE",
      },
      isFetching: false,
      isError: false,
    }),
    useCreateCheckout: () => idle,
    useBillingPortal: () => idle,
  };
});
jest.mock("@/lib/auth-context", () => ({
  AuthProvider: ({ children }: { children: React.ReactNode }) => children,
  useAuth: () => ({ isAuthenticated: true, isLoading: false, user: { role: "TENANT_ADMIN" } }),
}));

const view = (over: Partial<SubscriptionView> = {}): SubscriptionView => ({
  planKey: "STARTER",
  planName: "Starter",
  status: "ACTIVE",
  cycle: "MONTHLY",
  monthlyPrice: 99,
  annualPrice: null,
  isCustom: false,
  renewalAt: "2027-01-01T18:00:00.000Z",
  cancelAtPeriodEnd: false,
  downgradeToPlanKey: null,
  downgradeEffectiveAt: null,
  trialEndsAt: null,
  addons: [],
  flags: [],
  paymentRequired: false,
  ...over,
});
const firstCharge = { firstChargeAt: "2027-01-01T18:00:00.000Z" };
const page = () => renderWithProviders(<BillingSettingsPage />);
const text = () => document.body.textContent ?? "";

beforeEach(() => {
  mockSearch = "";
  mockDue = undefined;
  mockView = view();
});

it("an add-on before the first charge: nothing is charged now, no amount 'this cycle'", async () => {
  mockView = view(firstCharge);
  page();
  await userEvent.click(screen.getByRole("button", { name: "Enable" }));
  const dialog = within(screen.getByRole("dialog"));
  expect(
    dialog.getByText(/Nothing is charged now\. Your first charge on January 1, 2027/),
  ).toHaveTextContent("includes it, then $20.00/mo.");
  expect(text()).not.toMatch(/this cycle;|About \$/);
});

it("cancelled before the first charge: the plan ends, it never renews", () => {
  mockView = view({ ...firstCharge, cancelAtPeriodEnd: true });
  page();
  expect(text()).toMatch(/Your plan ends on .*2027\. Nothing is charged\./);
  expect(text()).not.toMatch(/renews/);
});

it("an invited Lite business in its trial is asked to add a card, not to pick a plan", () => {
  mockView = view({
    status: "TRIAL",
    trialEndsAt: "2099-01-01T00:00:00.000Z",
    selfPay: {
      eligible: true,
      reason: "lite_payment_due",
      chargesToday: 0,
      planKey: "LITE",
      planName: "Lite",
      monthly: 29,
      addons: [],
      firstFullChargeAt: null,
    },
  });
  page();
  expect(screen.getByRole("button", { name: "Add Your Card" })).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Pay now" })).toBeNull();
  expect(text()).not.toMatch(/pick a plan/);
});

it.each(["paid=1&card=1", "checkout=success"])(
  "back from Stripe (%s) before its message: nothing asks for a plan",
  (search) => {
    mockSearch = search;
    mockView = view({ status: "TRIAL", trialEndsAt: "2099-01-01T00:00:00.000Z" });
    page();
    expect(text()).not.toMatch(/pick a plan/);
    expect(screen.queryByRole("button", { name: "Add Your Card" })).toBeNull();
  },
);

it("an ended trial never also says 'Trial ends in 0 days'", () => {
  mockView = view({
    status: "TRIAL",
    trialEndsAt: "2020-01-01T00:00:00.000Z",
    selfPay: { eligible: true, reason: "trial_expired" } as SubscriptionView["selfPay"],
  });
  page();
  expect(text()).not.toMatch(/Trial ends in/);
});

it("by hand with an unpaid period: no 'renews', and the banner names what follows", () => {
  mockDue = { due: true, cardNeeded: false };
  page();
  expect(text()).not.toMatch(/renews/);
  const copy = paymentDueCopy(
    {
      due: true,
      pastDue: false,
      amountCents: 2730,
      periodLabel: "Jan 23 to Jan 31, 2027",
      periodStart: null,
      thenMonthlyCents: 9900,
      cardNeeded: false,
      chargeStartsOn: null,
      cardBy: null,
    },
    "admin",
  );
  expect(copy?.body).toBe(
    "Pay $27.30 for your Jan 23 to Jan 31, 2027 subscription to keep using RouteFlow. Then $99.00 on the 1st of each month.",
  );
});

it("a confirmation that is late: after 5 minutes on an untouched page the card can be added again", () => {
  jest.useFakeTimers();
  mockSearch = "paid=1&card=1";
  mockView = view({
    status: "TRIAL",
    trialEndsAt: "2099-01-01T00:00:00.000Z",
    selfPay: { eligible: true, reason: "trial_active" } as SubscriptionView["selfPay"],
  });
  page();
  expect(text()).toMatch(/Saving your card\.\.\./);
  expect(screen.queryByRole("button", { name: "Add Your Card" })).toBeNull();
  act(() => jest.advanceTimersByTime(5 * 60_000 + 1));
  expect(text()).not.toMatch(/Saving your card/);
  expect(text()).toMatch(/Card added\. It can take a few minutes to confirm\./);
  expect(text()).toMatch(/Your free trial runs until/);
  expect(screen.getByRole("button", { name: "Add Your Card" })).toBeInTheDocument();
  jest.useRealTimers();
});

it.each([
  [{ freeDaysEndAt: "2027-02-01T18:00:00.000Z" }, /Your next charge on February 1, 2027 includes/],
  [{ freeDaysEndAt: null }, /About \$20\.00 this cycle/],
])("an add-on on a saved card %j: the window says when it is charged", async (over, words) => {
  mockView = view(over);
  page();
  await userEvent.click(screen.getByRole("button", { name: "Enable" }));
  expect(screen.getByRole("dialog").textContent).toMatch(words);
});
