/** W-3038, W-3058: a special price is read on the card and in the summary of the plan it is for, and on no other. */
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
let mockKeepsFrom: string | null = null;
let mockPrices: unknown[] | null = null;
/** The server's figure for a picked plan the business has a special price for. */
let mockQuoted: Record<string, number> | null = {}; // null: an older server, its quote has no such field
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
      const list = { SCALE: 599, GROWTH: 249 }[b.planKey] ?? 0;
      h.onSuccess({
        planKey: b.planKey,
        planName: "Plan",
        cycle: "MONTHLY",
        isCustom: b.planKey === "ENTERPRISE",
        lines: [{ key: b.planKey, name: "Plan", quantity: 1, cyclePrice: list, included: false }],
        dueToday: list,
        renewalAt: "2027-01-15T00:00:00.000Z",
        change: {
          action: mockAction,
          proratedNow: null,
          ...(mockQuoted && { ownPrice: mockQuoted[b.planKey] ?? null }),
          keepsRenewalAt: mockKeepsFrom,
        },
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
  ownPrice: { planKey: "GROWTH", monthly: 100, annual: 1000 },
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
  mockKeepsFrom = null;
  mockPrices = null;
  mockQuoted = { GROWTH: 100 };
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

it("another plan: its card and the summary read the list price, and the own card keeps the special one", () => {
  render(<ChoosePlanPage />);
  choose("Scale");
  expect(summary().getAllByText("$599")).toHaveLength(2);
  expect(summary().queryByText("$100")).toBeNull();
  expect(card("Scale").getByText("$599")).toBeInTheDocument();
  expect(card("Growth").getByText("$100")).toBeInTheDocument();
});

it("on Scale with a price kept for Growth: Scale reads its list price, Growth $100, and picking back says $100", () => {
  mockCurrent = "SCALE";
  mockSub = view({ planKey: "SCALE", monthlyPrice: 599, annualPrice: null });
  render(<ChoosePlanPage />);
  expect(card("Scale").getByText("$599")).toBeInTheDocument();
  expect(card("Growth").getByText("$100")).toBeInTheDocument();
  expect(card("Growth").queryByText("$249")).toBeNull();
  choose("Growth");
  expect(summary().getAllByText("$100")).toHaveLength(2);
});

it("a business that left Enterprise at an agreed price can choose it back by itself", () => {
  mockSub = view({ ownPrice: { planKey: "ENTERPRISE", monthly: 100, annual: 1000 } });
  mockQuoted = { ENTERPRISE: 100 };
  render(<ChoosePlanPage />);
  expect(card("Growth").getByText("$249")).toBeInTheDocument();
  expect(card("Enterprise").getByText("$100")).toBeInTheDocument();
  choose("Enterprise");
  expect(summary().getAllByText("$100")).toHaveLength(2);
});

it("Enterprise stays a talk with sales for a business whose price is for another plan", () => {
  render(<ChoosePlanPage />);
  expect(card("Enterprise").getByRole("button", { name: "Contact sales" })).toBeInTheDocument();
});

it("a contact-sales answer names no price of theirs for another plan", () => {
  mockAction = "CONTACT_SALES";
  render(<ChoosePlanPage />);
  choose("Scale");
  expect(summary().getByText("$599")).toBeInTheDocument();
});

it("an Enterprise business reads its agreed price, not Custom", () => {
  mockCurrent = "ENTERPRISE";
  mockSub = view({ ownPrice: { planKey: "ENTERPRISE", monthly: 100, annual: 1000 } });
  render(<ChoosePlanPage />);
  expect(card("Enterprise").getByText("$100")).toBeInTheDocument();
  expect(card("Enterprise").getByText("/mo")).toBeInTheDocument();
});

it.each([
  ["kept for Growth", { planKey: "GROWTH", monthly: 100, annual: 1000 }, "$100"],
  ["none", null, "$249"],
])("an Enterprise business, special price %s: Enterprise reads Custom", (_n, ownPrice, growth) => {
  mockCurrent = "ENTERPRISE";
  mockSub = view({ monthlyPrice: null, annualPrice: null, ownPrice });
  render(<ChoosePlanPage />);
  expect(card("Enterprise").getByText("Custom")).toBeInTheDocument();
  expect(card("Enterprise").queryByText(/\$/)).toBeNull();
  expect(card("Growth").getByText(growth)).toBeInTheDocument();
});

describe("an older server, which names no plan with the special price", () => {
  beforeEach(() => {
    mockSub = view({ planKey: "GROWTH", ownPrice: { monthly: 100 } });
    mockQuoted = null;
  });

  it("the plan they are on: card, summary and due today read $100", () => {
    render(<ChoosePlanPage />);
    expect(card("Growth").getByText("$100")).toBeInTheDocument();
    expect(card("Scale").getByText("$599")).toBeInTheDocument();
    choose("Growth");
    expect(summary().getAllByText("$100")).toHaveLength(2);
    expect(summary().queryByText("$249")).toBeNull();
  });

  it.each([
    ["monthly: that server still charges it on Scale", 100, "$100"],
    ["yearly only: Scale's list price", null, "$599"],
  ])("another plan picked, special price %s", (_n, monthly, shown) => {
    mockSub = view({ planKey: "GROWTH", ownPrice: { monthly } });
    render(<ChoosePlanPage />);
    choose("Scale");
    expect(summary().getAllByText(shown)).toHaveLength(2);
  });

  it("Enterprise reads its amount", () => {
    mockCurrent = "ENTERPRISE";
    mockSub = view({ planKey: "ENTERPRISE", ownPrice: { monthly: 100 } });
    render(<ChoosePlanPage />);
    expect(card("Enterprise").getByText("$100")).toBeInTheDocument();
    expect(card("Growth").getByText("$249")).toBeInTheDocument();
  });

  it("the new server's null stays the list price, whatever the page had read before", () => {
    mockQuoted = {};
    render(<ChoosePlanPage />);
    choose("Growth");
    expect(summary().getAllByText("$249")).toHaveLength(2);
  });
});

it("without a special price the cards and summary read the list price", () => {
  mockSub = view({ ownPrice: null, monthlyPrice: 199 });
  mockQuoted = {};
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

it("with the page's price unread the summary still reads the server's figure for the pick", () => {
  mockSub = undefined;
  render(<ChoosePlanPage />);
  choose("Growth");
  expect(summary().getAllByText("$100")).toHaveLength(2);
  expect(summary().queryByText("$249")).toBeNull();
});

it("without the recommendation answer the own card still reads the special price", () => {
  mockRecRead = false;
  mockSub = view({ planKey: "GROWTH" });
  render(<ChoosePlanPage />);
  expect(card("Growth").getByText("$100")).toBeInTheDocument();
});

it("an agreed price with cents reads as the confirm writes it", () => {
  mockSub = view({
    monthlyPrice: 99.5,
    ownPrice: { planKey: "GROWTH", monthly: 99.5, annual: 995 },
  });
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

it.each([
  ["a special price", 1200, "$1,200.00"],
  ["the list price", 599, "$599.00"],
])("keeping the plan at %s: the window says from which day it pays what", (_n, monthly, says) => {
  mockCurrent = "SCALE";
  mockAction = "KEEP_CURRENT";
  mockKeepsFrom = "2027-02-01T12:00:00.000Z";
  mockSub = view({
    status: "ACTIVE",
    planKey: "SCALE",
    planName: "Scale",
    cycle: "MONTHLY",
    monthlyPrice: monthly,
    renewalAt: mockKeepsFrom,
    downgradeToPlanKey: "GROWTH",
  });
  render(<ChoosePlanPage />);
  fireEvent.click(card("Scale").getByRole("button", { name: "Keep this plan" }));
  expect(
    summary().getByText(`You keep Scale. From February 1 it is ${says} a month.`),
  ).toBeInTheDocument();
});
