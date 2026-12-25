/** W-3038: a business with a special price reads it on its own plan's card and in the summary, as the confirm says it. */
import * as React from "react";
import { fireEvent, render, screen, within } from "@testing-library/react";
import ChoosePlanPage from "./page";

jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: jest.fn() }),
}));
jest.mock("@tanstack/react-query", () => ({
  ...jest.requireActual("@tanstack/react-query"),
  useQueryClient: () => ({ invalidateQueries: jest.fn() }),
}));
jest.mock("@/lib/tenant-timezone", () => ({
  useTenantTimeZoneQuery: () => ({ zone: "America/Chicago", isError: false }),
}));

const plan = (planKey: string, name: string, monthly: number | null, sortOrder: number) => ({
  planKey,
  name,
  monthlyPrice: monthly,
  annualPrice: null,
  isCustom: monthly == null,
  sortOrder,
});

let mockSub: unknown;
let mockCurrent = "GROWTH";
let mockAction = "SUBSCRIBE";
jest.mock("@/lib/api/billing", () => ({
  ...jest.requireActual("@/lib/api/billing"),
  usePlans: () => ({
    isLoading: false,
    data: {
      plans: [
        plan("GROWTH", "Growth", 249, 1),
        plan("SCALE", "Scale", 599, 2),
        plan("ENTERPRISE", "Enterprise", null, 3),
      ],
    },
  }),
  useRecommendation: () => ({ data: { currentPlanKey: mockCurrent } }),
  useSubscription: () => ({ data: mockSub }),
  useQuote: () => ({
    mutate: (b: { planKey: string }, h: { onSuccess: (q: unknown) => void }) => {
      const list = b.planKey === "SCALE" ? 599 : 249;
      h.onSuccess({
        planKey: b.planKey,
        planName: "Plan",
        cycle: "MONTHLY",
        isCustom: false,
        lines: [{ key: b.planKey, name: "Plan", quantity: 1, cyclePrice: list, included: false }],
        dueToday: list,
        renewalAt: "2027-01-15T00:00:00.000Z",
        change: { action: mockAction, proratedNow: null },
      });
    },
    isPending: false,
  }),
  useSubscribe: () => ({ mutate: jest.fn(), isPending: false }),
  useUpgrade: () => ({ mutate: jest.fn(), isPending: false }),
  useDowngrade: () => ({ mutate: jest.fn(), isPending: false }),
  useResumeSubscription: () => ({ mutate: jest.fn(), isPending: false }),
  useCreateCheckout: () => ({ mutate: jest.fn(), isPending: false }),
}));

const view = (over: Record<string, unknown> = {}) => ({
  status: "TRIAL",
  renewalAt: null,
  monthlyPrice: 100,
  annualPrice: 1000,
  ownPrice: { monthly: 100 },
  ...over,
});
const card = (name: string) =>
  within(screen.getByRole("heading", { name }).closest("div.p-5") as HTMLElement);
const summary = () =>
  within(screen.getByRole("heading", { name: "Summary" }).closest("div.p-5") as HTMLElement);
const choose = (name: string) =>
  fireEvent.click(card(name).getByRole("button", { name: "Choose" }));

beforeEach(() => {
  mockSub = view();
  mockCurrent = "GROWTH";
  mockAction = "SUBSCRIBE";
});

it("own plan: card, plan line and due today read the special price; other cards the list price", () => {
  render(<ChoosePlanPage />);
  expect(card("Growth").getByText("$100")).toBeInTheDocument();
  expect(card("Scale").getByText("$599")).toBeInTheDocument();
  expect(card("Enterprise").getByText("Custom")).toBeInTheDocument();
  choose("Growth");
  expect(summary().getAllByText("$100")).toHaveLength(2);
  expect(summary().queryByText("$249")).toBeNull();
});

it("after a pick of another plan the summary names what is charged", () => {
  render(<ChoosePlanPage />);
  choose("Scale");
  expect(summary().getAllByText("$100")).toHaveLength(2);
  expect(card("Scale").getByText("$599")).toBeInTheDocument();
});

it("a contact-sales answer names no price of theirs for another plan", () => {
  mockAction = "CONTACT_SALES";
  render(<ChoosePlanPage />);
  choose("Scale");
  expect(summary().getByText("$599")).toBeInTheDocument();
});

it("an Enterprise business reads its agreed price, not Custom", () => {
  mockCurrent = "ENTERPRISE";
  render(<ChoosePlanPage />);
  expect(card("Enterprise").getByText("$100")).toBeInTheDocument();
  expect(card("Enterprise").getByText("/mo")).toBeInTheDocument();
});

it("without a special price the cards and summary read the list price", () => {
  mockSub = view({ ownPrice: null, monthlyPrice: 199 });
  render(<ChoosePlanPage />);
  expect(card("Growth").getByText("$249")).toBeInTheDocument();
  choose("Scale");
  expect(summary().getAllByText("$599")).toHaveLength(2);
});

it("while the price is unread the own card shows neither a zero nor the list price", () => {
  mockSub = undefined;
  render(<ChoosePlanPage />);
  expect(card("Growth").getByText("—")).toBeInTheDocument();
  expect(card("Growth").queryByText("$249")).toBeNull();
});
