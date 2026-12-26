/**
 * W-2917 P3, the person's side: a trial with days left says until when it runs and has one button, Add Your Card. The
 * confirm names what is charged today and when the first charge is before Stripe opens, and posts those same terms.
 */
import * as React from "react";
import userEvent from "@testing-library/user-event";
import type { SelfPayView } from "@routeflow/types";
import { renderWithProviders, screen, within } from "@/test-utils/render";
import type { SubscriptionView } from "@/lib/api/billing";
import BillingSettingsPage from "./page";

let mockSearch = "";
jest.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(mockSearch),
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
}));
jest.mock("@/lib/tenant-timezone", () => ({
  useTenantTimeZoneQuery: () => ({ zone: "America/Chicago", isError: false }),
}));
let mockView: SubscriptionView;
const mockCheckout = jest.fn();
const mockCancel = jest.fn();
jest.mock("@/lib/api/billing", () => {
  const idle = { mutate: jest.fn(), isPending: false };
  return {
    ...jest.requireActual("@/lib/api/billing"),
    useFinishCheckout: () => idle,
    useBillingStatus: () => ({ data: undefined }),
    useSubscription: () => ({ data: mockView, isLoading: false, isError: false }),
    useUsage: () => ({ data: [], isLoading: false }),
    usePlans: () => ({ data: { plans: [], addons: [] }, isLoading: false }),
    useCancelSubscription: () => ({ mutate: mockCancel, isPending: false }),
    useResumeSubscription: () => idle,
    useEnableAddon: () => idle,
    useDisableAddon: () => idle,
    useProrationPreview: () => ({ isLoading: false, isFetching: false, isError: false }),
    useCreateCheckout: () => ({ mutate: mockCheckout, isPending: false }),
    useBillingPortal: () => idle,
  };
});
let mockRole = "TENANT_ADMIN";
jest.mock("@/lib/auth-context", () => ({
  AuthProvider: ({ children }: { children: React.ReactNode }) => children,
  useAuth: () => ({ isAuthenticated: true, isLoading: false, user: { role: mockRole } }),
}));

const lines = [{ name: "Enterprise", quantity: 1, monthly: 100 }];
const selfPay = (over: Partial<SelfPayView> = {}): SelfPayView => ({
  eligible: true,
  reason: "trial_active",
  planKey: "ENTERPRISE",
  planName: "Enterprise",
  monthly: 100,
  addons: [],
  checkoutLines: lines,
  checkoutTotal: 100,
  firstFullChargeAt: "2027-01-01T12:00:00.000Z",
  chargesToday: 0,
  chargesTodayFor: null,
  ...over,
});
const view = (over: Partial<SubscriptionView> = {}): SubscriptionView => ({
  planKey: "ENTERPRISE",
  planName: "Enterprise",
  status: "TRIAL",
  cycle: "MONTHLY",
  monthlyPrice: 100,
  annualPrice: null,
  isCustom: true,
  renewalAt: null,
  cancelAtPeriodEnd: false,
  downgradeToPlanKey: null,
  downgradeEffectiveAt: null,
  trialEndsAt: "2026-12-31T21:26:00.000Z",
  addons: [],
  flags: [],
  paymentRequired: false,
  selfPay: selfPay(),
  ...over,
});
const addCard = () => screen.queryByRole("button", { name: "Add Your Card" });

beforeEach(() => {
  jest.clearAllMocks();
  mockSearch = "";
  mockRole = "TENANT_ADMIN";
  mockView = view();
});

it("says until when the trial runs, with one button and no Pay now", () => {
  renderWithProviders(<BillingSettingsPage />);
  expect(screen.getByText("Your free trial runs until December 31, 2026.")).toBeInTheDocument();
  expect(addCard()).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Pay now" })).toBeNull();
});

it("the confirm says nothing is charged today and the first charge, then posts those terms", async () => {
  renderWithProviders(<BillingSettingsPage />);
  await userEvent.click(addCard()!);
  const dialog = within(screen.getByRole("dialog"));
  expect(
    dialog.getByText(
      "Nothing is charged today. First charge: $100.00 on January 1, 2027, then every month on the 1st.",
    ),
  ).toBeInTheDocument();
  expect(dialog.getByRole("button", { name: "Not Now" })).toBeEnabled();
  await userEvent.click(dialog.getByRole("button", { name: "Continue" }));
  expect(mockCheckout.mock.calls[0][0]).toEqual({
    shown: {
      monthly: 100,
      firstFullChargeAt: "2027-01-01T12:00:00.000Z",
      checkoutLines: lines,
      chargesToday: 0,
    },
  });
});

it("?card=add opens the confirm; a month due today is named with its amount and the next charge", () => {
  mockSearch = "card=add";
  mockView = view({
    selfPay: selfPay({
      firstFullChargeAt: "2027-02-01T12:00:00.000Z",
      chargesToday: 100,
      chargesTodayFor: "January 2027",
    }),
  });
  renderWithProviders(<BillingSettingsPage />);
  expect(
    screen.getByText(
      "Today: $100.00 for January 2027. Next charge: $100.00 on February 1, 2027, then every month on the 1st.",
    ),
  ).toBeInTheDocument();
  expect(screen.queryByText(/Nothing is charged today/)).toBeNull();
});

it.each([
  [
    0,
    null,
    "2027-01-01T12:00:00.000Z",
    "Nothing is charged today. First charge: $100.00 on January 1, 2027, then every month on the 1st.",
  ],
  [
    100,
    "January 2027",
    "2027-02-01T12:00:00.000Z",
    "Today: $100.00 for January 2027. Next charge: $100.00 on February 1, 2027, then every month on the 1st.",
  ],
])(
  "an invited Lite business on a trial, %s due today: Add Your Card says what Stripe takes",
  async (chargesToday, chargesTodayFor, firstFullChargeAt, line) => {
    mockView = view({
      selfPay: selfPay({
        reason: "lite_payment_due",
        chargesToday,
        chargesTodayFor,
        firstFullChargeAt,
      }),
    });
    renderWithProviders(<BillingSettingsPage />);
    await userEvent.click(addCard()!);
    expect(screen.getByText(line)).toBeInTheDocument();
    expect(screen.queryByText(/Today you pay only for the days/)).toBeNull();
    expect(screen.getByRole("button", { name: "Continue" })).toBeEnabled();
  },
);

it("without the server's figure for today, Continue stays off", () => {
  mockSearch = "card=add";
  mockView = view({ selfPay: selfPay({ chargesToday: undefined }) });
  renderWithProviders(<BillingSettingsPage />);
  expect(screen.getByRole("button", { name: "Continue" })).toBeDisabled();
});

it.each([
  [
    "staff",
    "OPERATOR",
    selfPay({ eligible: false, reason: "not_admin", offerReason: "trial_active" }),
  ],
  ["no price", "TENANT_ADMIN", selfPay({ eligible: false, reason: "no_price" })],
])("%s: no card button, the trial line as before", (_who, role, pay) => {
  mockRole = role;
  mockView = view({ selfPay: pay });
  renderWithProviders(<BillingSettingsPage />);
  expect(addCard()).toBeNull();
  expect(screen.getByText(/Trial ends in/)).toBeInTheDocument();
  expect(screen.queryByText("Ask your account admin to pay.")).toBeNull();
});

describe("the free days after the card", () => {
  const card = (over: Partial<SubscriptionView> = {}) =>
    view({
      status: "ACTIVE",
      selfPay: selfPay({ eligible: false, reason: "live_subscription" }),
      renewalAt: "2027-01-01T12:00:00.000Z",
      firstChargeAt: "2027-01-01T12:00:00.000Z",
      nextCharge: { amount: 100, date: "2027-01-01T12:00:00.000Z", dateLabel: "Jan 1" },
      ...over,
    });

  it("back from Stripe: Card added, with the first charge", () => {
    mockSearch = "paid=1&card=1";
    mockView = card();
    renderWithProviders(<BillingSettingsPage />);
    expect(screen.getByText("Card added. First charge January 1, 2027.")).toBeInTheDocument();
    expect(screen.getByText(/first charge \$100\.00 on/)).toBeInTheDocument();
  });

  it("cancelling says that the card will not be charged, before and after", async () => {
    mockView = card();
    const r = renderWithProviders(<BillingSettingsPage />);
    await userEvent.click(screen.getByRole("button", { name: "Cancel subscription" }));
    expect(
      within(screen.getByRole("dialog")).getByText(/Your card will not be charged\./),
    ).toBeInTheDocument();
    r.unmount();
    mockView = card({ cancelAtPeriodEnd: true });
    renderWithProviders(<BillingSettingsPage />);
    expect(screen.getByText(/Your plan ends on .* Nothing is charged\./)).toBeInTheDocument();
  });
});

it("W-3114: an Enterprise business with a price of its own reads the amount, to the cent", () => {
  mockView = view({
    monthlyPrice: 1250.5,
    ownPrice: { planKey: "ENTERPRISE", monthly: 1250.5, annual: 12505 },
  });
  renderWithProviders(<BillingSettingsPage />);
  expect(screen.getByText(/\$1,250\.50\/mo/)).toBeInTheDocument();
  expect(screen.queryByText(/Custom pricing/)).toBeNull();
});

it.each([
  ["kept for Growth", { planKey: "GROWTH", monthly: 100, annual: 1000 }, null],
  [
    "kept for Growth, Enterprise has a list price",
    { planKey: "GROWTH", monthly: 100, annual: 1000 },
    900,
  ],
  ["none", null, null],
])(
  "W-3058: an Enterprise business, special price %s: Custom pricing",
  (_n, ownPrice, monthlyPrice) => {
    mockView = view({ monthlyPrice, ownPrice });
    renderWithProviders(<BillingSettingsPage />);
    expect(screen.getByText(/^Custom pricing/)).toBeInTheDocument();
    expect(screen.queryByText(/\$(100|900)\/mo/)).toBeNull();
  },
);
