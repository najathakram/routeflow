import * as React from "react";
import { renderWithProviders, screen } from "@/test-utils/render";
import { BadDebtsReport } from "./BadDebtsReport";

/**
 * 662 S1: the Bad Debts report prints the API's `periodTotals` and computes nothing. The screen sends no date range, so
 * no label names a period. "Reinstated" and "Net" show only when reinstated is not 0.
 */
let mockReport: unknown = null;
jest.mock("@/lib/api/finance", () => ({
  ...jest.requireActual("@/lib/api/finance"),
  useBadDebtsReport: () => ({
    data: mockReport,
    isLoading: false,
    isFetching: false,
    isError: false,
    refetch: jest.fn(),
  }),
}));

const ui = {
  ErrorState: () => <div>error</div>,
  SkeletonRows: () => <tr />,
};

const report = (periodTotals: Record<string, number>) => ({
  data: [],
  total: 0,
  expense: periodTotals.preTax,
  periodTotals,
});

describe("BadDebtsReport (662 S1)", () => {
  it("T6 shows the sales tax in written-off balances", () => {
    mockReport = report({ writtenOff: 107, reinstated: 0, net: 107, preTax: 100, salesTax: 7 });
    renderWithProviders(<BadDebtsReport ui={ui} />);

    expect(screen.getByText("Sales tax in written-off balances")).toBeInTheDocument();
    expect(screen.getByText("$7.00")).toBeInTheDocument();
    expect(screen.queryByText(/Reinstated/)).not.toBeInTheDocument();
  });

  it("T7 prints the API's salesTax and computes nothing", () => {
    mockReport = report({ writtenOff: 10, reinstated: 0, net: 10, preTax: 5, salesTax: 1.23 });
    renderWithProviders(<BadDebtsReport ui={ui} />);

    expect(screen.getByText("$1.23")).toBeInTheDocument();
    expect(screen.queryByText("$5.00")).not.toBeInTheDocument();
  });

  it("T8 reinstated and net show when reinstated is not 0", () => {
    mockReport = report({
      writtenOff: 53.5,
      reinstated: 107,
      net: -53.5,
      preTax: -50,
      salesTax: -3.5,
    });
    renderWithProviders(<BadDebtsReport ui={ui} />);

    expect(screen.getByText("Reinstated")).toBeInTheDocument();
    expect(screen.getByText("$107.00")).toBeInTheDocument();
    expect(screen.getByText("Net")).toBeInTheDocument();
    expect(screen.getByText("-$53.50")).toBeInTheDocument();
  });
});
