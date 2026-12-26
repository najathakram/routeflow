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
let mockRecRead = true;
let mockPrices: unknown[] | null = null;
jest.mock("@/lib/api/billing", () => ({
  ...jest.requireActual("@/lib/api/billing"),
  usePlans: () => ({
    isLoading: false,
    data: {
      plans: mockPrices?.map((v, i) => ({
        ...plan(`P${i}`, `P${i}`, 1, i),
        monthlyPrice: v,
      })) ?? [
        plan("GROWTH", "Growth", 249, 1),
        plan("SCALE", "Scale", 599, 2),
        plan("ENTERPRISE", "Enterprise", null, 3),
      ],
    },
  }),
  useRecommendation: () => ({ data: mockRecRead ? { currentPlanKey: mockCurrent } : undefined }),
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
  mockRecRead = true;
  mockPrices = null;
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

it("with the price unread, a pick of another plan never prints the list price as theirs", () => {
  mockSub = undefined;
  render(<ChoosePlanPage />);
  choose("Scale");
  expect(summary().getAllByText("—")).toHaveLength(2);
  expect(summary().queryByText("$599")).toBeNull();
});

it("without the recommendation answer the own card still reads the special price", () => {
  mockRecRead = false;
  mockSub = view({ planKey: "GROWTH" });
  render(<ChoosePlanPage />);
  expect(card("Growth").getByText("$100")).toBeInTheDocument();
});

it("an agreed price with cents reads as the confirm writes it", () => {
  mockSub = view({ monthlyPrice: 99.5, ownPrice: { monthly: 99.5 } });
  render(<ChoosePlanPage />);
  expect(card("Growth").getByText("$99.50")).toBeInTheDocument();
});

// the catalog sends a price as text ("99"), a quote and the subscription as a number
it.each([
  ["99", "$99"],
  ["99.00", "$99"],
  ["99.50", "$99.50"],
  [100, "$100"],
  [99.5, "$99.50"],
  [null, "Custom"],
  ["", "Custom"],
  ["abc", "\u2014"],
  [undefined, "\u2014"],
])("a list price of %p reads %s on its card", (value, shown) => {
  mockPrices = [value];
  render(<ChoosePlanPage />);
  expect(card("P0").getByText(shown as string)).toBeInTheDocument();
});
