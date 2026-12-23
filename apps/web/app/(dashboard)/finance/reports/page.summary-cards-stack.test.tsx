import * as React from "react";
import { renderWithProviders, screen } from "@/test-utils/render";
import FinanceReportsPage from "./page";

let mockReport = "profit-loss";
const query = (data: unknown) => ({
  data,
  isLoading: false,
  isFetching: false,
  isError: false,
  refetch: jest.fn(),
});
jest.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(`report=${mockReport}`),
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  usePathname: () => "/finance/reports",
}));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
jest.mock("@/lib/api/addons", () => ({
  ...jest.requireActual("@/lib/api/addons"),
  useFleetAccess: () => ({ fleet: true, loading: false }),
}));
jest.mock("@/lib/api/finance", () => ({
  ...jest.requireActual("@/lib/api/finance"),
  useProfitAndLoss: () =>
    query({
      revenue: 1234567.89,
      cogs: 0,
      grossProfit: 1234567.89,
      operatingExpenses: 2469135.78,
      netProfit: -1234567.89,
    }),
  useCashFlow: () => query({ totalIn: 1234567.89, totalOut: 2469135.78, netCashFlow: -1234567.89 }),
  usePaymentsReceivedReport: () => query({ data: [], total: 0 }),
}));
jest.mock("@/lib/api-client", () => ({
  ...jest.requireActual("@/lib/api-client"),
  apiClient: {
    get: jest.fn().mockResolvedValue({ data: [] }),
    post: jest.fn(),
    patch: jest.fn(),
    delete: jest.fn(),
  },
}));

describe("Report summary cards on a narrow report column", () => {
  it.each([
    ["profit-loss", "-$1,234,567.89"],
    ["cashflow", "-$1,234,567.89"],
  ])("%s stacks the cards and keeps the amount whole", async (report, amount) => {
    mockReport = report;
    renderWithProviders(<FinanceReportsPage />);
    const figure = (await screen.findAllByText(amount))[0];
    const card = figure.parentElement!;
    const grid = card.parentElement!;
    expect(grid.className).toContain("grid-cols-1");
    expect(grid.className).not.toMatch(/(^|\s)grid-cols-3/);
    expect(card.className).toContain("min-w-0");
    expect(figure.className).toContain("tabular-nums");
  });
});

// W-2567: both reports that show money received say, with its date, how it reads now
describe("The money-received note", () => {
  it.each(["payments-received", "cashflow"])("is on the %s report", async (report) => {
    mockReport = report;
    renderWithProviders(<FinanceReportsPage />);
    expect(
      await screen.findByText(/^Since 22 December 2026, a payment counts in full/),
    ).toBeInTheDocument();
  });
});
