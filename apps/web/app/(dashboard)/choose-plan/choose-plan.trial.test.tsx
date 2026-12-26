/** W-2917 P3: a plan picked with days left in the trial keeps the trial and goes on to the card step. */
import * as React from "react";
import { fireEvent, render, screen } from "@testing-library/react";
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

const plan = (planKey: string, name: string, monthlyPrice: number | null, sortOrder: number) => ({
  planKey,
  name,
  monthlyPrice,
  annualPrice: null,
  isCustom: monthlyPrice == null,
  featureFlags: [],
  sortOrder,
});
let mockEligible = true;
const mockSubscribe = jest.fn();
const mockQuote = jest.fn((_body: unknown, h: { onSuccess: (q: unknown) => void }) =>
  h.onSuccess({
    planKey: "GROWTH",
    planName: "Growth",
    cycle: "MONTHLY",
    isCustom: false,
    lines: [{ key: "base", name: "Growth", quantity: 1, cyclePrice: 249, included: false }],
    dueToday: 249,
    renewalAt: "2027-01-24T00:00:00.000Z",
    change: { action: "SUBSCRIBE", proratedNow: null, keepsTrial: true },
  }),
);
jest.mock("@/lib/api/billing", () => {
  const idle = { mutate: jest.fn(), isPending: false };
  return {
    ...jest.requireActual("@/lib/api/billing"),
    usePlans: () => ({
      isLoading: false,
      data: {
        plans: [plan("GROWTH", "Growth", 249, 1), plan("ENTERPRISE", "Enterprise", null, 2)],
      },
    }),
    useRecommendation: () => ({ data: { currentPlanKey: "ENTERPRISE", recommendedPlanKey: null } }),
    useSubscription: () => ({
      data: {
        planKey: "ENTERPRISE",
        status: "TRIAL",
        renewalAt: null,
        selfPay: { eligible: mockEligible, reason: mockEligible ? "trial_active" : "no_price" },
      },
    }),
    useQuote: () => ({
      mutate: (body: unknown, h: { onSuccess: (q: unknown) => void }) => mockQuote(body, h),
      isPending: false,
    }),
    useSubscribe: () => ({ mutate: (...a: unknown[]) => mockSubscribe(...a), isPending: false }),
    useUpgrade: () => idle,
    useDowngrade: () => idle,
    useResumeSubscription: () => idle,
    useCreateCheckout: () => idle,
  };
});

beforeEach(() => {
  jest.clearAllMocks();
  mockEligible = true;
});

it("nothing is due for the pick, the trial goes on, and it never says Subscribed", () => {
  render(<ChoosePlanPage />);
  fireEvent.click(screen.getByRole("button", { name: "Choose" }));
  expect(screen.getByText("Due today").nextSibling).toHaveTextContent("$0");
  expect(
    screen.getByText("Your free trial goes on. Next, you can add your card."),
  ).toBeInTheDocument();
  expect(screen.queryByText(/Renews/)).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Choose Growth" }));
  expect(mockSubscribe.mock.calls[0][0]).toEqual({ planKey: "GROWTH", cycle: "MONTHLY" });
  mockSubscribe.mock.calls[0][1].onSuccess();
  expect(mockToast).toHaveBeenCalledWith({
    title: "Growth chosen",
    description: "Your free trial goes on.",
  });
});

it("the business's own custom plan offers the card step; without a price it stays Contact sales", () => {
  const r = render(<ChoosePlanPage />);
  expect(screen.getByRole("link", { name: "Add Your Card" })).toHaveAttribute(
    "href",
    "/settings/billing?card=add",
  );
  r.unmount();
  mockEligible = false;
  render(<ChoosePlanPage />);
  expect(screen.getByRole("button", { name: "Contact sales" })).toBeInTheDocument();
});

it("W-3000: a reader with no card step is not told to add a card", () => {
  mockEligible = false;
  render(<ChoosePlanPage />);
  fireEvent.click(screen.getByRole("button", { name: "Choose" }));
  expect(screen.getByText("Your free trial goes on.")).toBeInTheDocument();
});
