import * as React from "react";
import { renderWithProviders, screen } from "@/test-utils/render";
import FinanceDashboardPage from "./page";

/** W-2737: the last tile says what is still owed on this month's invoices, the server's own figure, never sales minus receipts. */
jest.mock("next/navigation", () => ({
  ...jest.requireActual("next/navigation"),
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), prefetch: jest.fn() }),
  usePathname: () => "/finance/dashboard",
}));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
jest.mock("@/lib/api/plan-flags", () => ({
  usePlanFlag: () => ({ enabled: true, resolved: true, failed: false }),
}));

type Query = { data?: unknown; isLoading: boolean; isError: boolean };
let query: Query;
jest.mock("@/lib/api/finance", () => ({
  useFinanceDashboard: () => ({ ...query, refetch: jest.fn() }),
}));

const none = { sales: 0, receipts: 0, due: 0 };
const month = (thisMonth: typeof none) => ({
  arAging: {
    total: 0,
    overdue: 0,
    over30: 0,
    current: 0,
    days1_30: 0,
    days31_60: 0,
    days61_90: 0,
    days90plus: 0,
    deliveredNotInvoiced: 0,
    topOwers: [],
    oldestOverdue: [],
  },
  monthlySales: { data: [], totalSales: 0, totalReceipts: 0, totalExpenses: 0 },
  topExpenses: [],
  summaryTable: { today: none, thisWeek: none, thisMonth, thisQuarter: none, thisYear: none },
});
const tile = () => screen.getByText("Still owed on this month's invoices").closest("a")!;

it("an old invoice paid this month doesn't lower the figure", () => {
  // $100 invoiced this month, $60 of it paid, and $900 received for an older invoice.
  query = {
    data: month({ sales: 100, receipts: 960, due: 40 }),
    isLoading: false,
    isError: false,
  };
  renderWithProviders(<FinanceDashboardPage />);
  expect(tile()).toHaveTextContent("$40.00");
  expect(tile()).toHaveAttribute("href", "/invoices?status=OVERDUE");
});

it("this month's invoices all paid: a real zero", () => {
  query = { data: month({ sales: 100, receipts: 60, due: 0 }), isLoading: false, isError: false };
  renderWithProviders(<FinanceDashboardPage />);
  expect(tile()).toHaveTextContent("$0.00");
});

it.each<[string, Query, RegExp | null]>([
  ["loading", { isLoading: true, isError: false }, null],
  ["a failed read", { isLoading: false, isError: true }, /couldn't load receivables/i],
  [
    "offline, the read not sent",
    { isLoading: false, isError: false },
    /couldn't load receivables/i,
  ],
])("%s: no tile claims a zero", (_name, state, says) => {
  query = state;
  const { container } = renderWithProviders(<FinanceDashboardPage />);
  expect(container.textContent).not.toContain("$0.00");
  if (says) expect(screen.getByRole("alert")).toHaveTextContent(says);
  else expect(screen.queryByRole("alert")).toBeNull();
});

// jsdom has no layout: the pin is the wrapper; the phone view was checked in Chrome.
it("the table with the same figure scrolls sideways, by touch and by keyboard", () => {
  query = { data: month({ sales: 100, receipts: 60, due: 40 }), isLoading: false, isError: false };
  renderWithProviders(<FinanceDashboardPage />);
  const scroller = screen.getByRole("region", { name: "Sales, Receipts & Dues" });
  expect(scroller).toHaveClass("overflow-x-auto");
  expect(scroller).toHaveAttribute("tabindex", "0");
  expect(scroller).toContainElement(screen.getByRole("columnheader", { name: "Due" }));
});
