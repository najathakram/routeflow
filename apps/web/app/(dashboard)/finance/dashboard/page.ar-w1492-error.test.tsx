import * as React from "react";
import { renderWithProviders, screen } from "@/test-utils/render";
import FinanceDashboardPage from "./page";

/**
 * W-1492 PR-2 beta: when the finance dashboard query errors with no data, the page renders ONE not-loaded state
 * (error and Try again), never a figure that reads as $0.00 or "No outstanding receivables". A failed refresh that
 * still has data keeps showing it, and a real zero-owed tenant keeps its real zeros.
 */
jest.mock("next/navigation", () => ({
  ...jest.requireActual("next/navigation"),
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), prefetch: jest.fn() }),
  usePathname: () => "/finance/dashboard",
}));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
jest.mock("@/lib/api/plan-flags", () => ({
  usePlanFlag: () => ({ enabled: true, resolved: true, failed: false }),
}));

const refetch = jest.fn();
let query: { data: unknown; isError: boolean } = { data: undefined, isError: true };
jest.mock("@/lib/api/finance", () => ({
  useFinanceDashboard: () => ({ ...query, isLoading: false, refetch }),
}));

const month = { sales: 10, receipts: 5, due: 5 };
const aging = (total: number) => ({
  total,
  overdue: total,
  over30: total,
  current: 0,
  days1_30: 0,
  days31_60: 0,
  days61_90: 0,
  days90plus: 0,
  deliveredNotInvoiced: 0,
  topOwers: [],
  oldestOverdue: [],
});
const dashboard = (total: number) => ({
  arAging: aging(total),
  monthlySales: { data: [], totalSales: 10, totalReceipts: 5, totalExpenses: 2 },
  topExpenses: [],
  summaryTable: {
    today: month,
    thisWeek: month,
    thisMonth: month,
    thisQuarter: month,
    thisYear: month,
  },
});

beforeEach(() => refetch.mockClear());

describe("Finance overview when receivables fail to load (W-1492)", () => {
  it("no data and an error: one error state with Try again, no figure anywhere", () => {
    query = { data: undefined, isError: true };
    const { container } = renderWithProviders(<FinanceDashboardPage />);
    expect(screen.getByRole("alert").textContent).toMatch(/couldn't load receivables/i);
    expect(container.textContent).not.toContain("$0.00");
    expect(screen.queryByText(/no outstanding receivables/i)).toBeNull();
    expect(screen.queryByText("Outstanding AR")).toBeNull();
    screen.getByRole("button", { name: "Try again" }).click();
    expect(refetch).toHaveBeenCalledTimes(1);
  });
  it("a failed refresh with data on screen keeps the stale figures", () => {
    query = { data: dashboard(1000), isError: true };
    renderWithProviders(<FinanceDashboardPage />);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByText("Outstanding AR").closest(".rounded-card")!.textContent).toContain(
      "$1,000.00",
    );
  });
  it("a tenant that really owes nothing still reads $0.00 and the empty line", () => {
    query = { data: dashboard(0), isError: false };
    renderWithProviders(<FinanceDashboardPage />);
    expect(screen.getByText("Outstanding AR").closest(".rounded-card")!.textContent).toContain(
      "$0.00",
    );
    expect(screen.getByText(/no outstanding receivables/i)).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
