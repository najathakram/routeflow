import * as React from "react";
import { renderWithProviders, screen, within } from "@/test-utils/render";
import { BadDebtsReport, UNDATED_NOTE } from "./BadDebtsReport";

/**
 * 662 S1: the Bad Debts report prints the API's `periodTotals` and computes nothing. The screen sends no date range, so
 * no label names a period. "Write-off taken back" and "Net" show only when reinstated is not 0.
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

const row = (writtenOffAt: string | null) => ({
  id: "i1",
  invoiceNumber: "INV-1",
  customer: { businessName: "Acme" },
  writtenOffAt,
  writeOffReason: null,
  balance: 107,
});

const report = (periodTotals: Record<string, number>, data: unknown[] = []) => ({
  data,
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
    expect(screen.queryByText(/Write-off taken back/)).not.toBeInTheDocument();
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

    expect(screen.getByText("Write-off taken back")).toBeInTheDocument();
    expect(screen.getByText("$107.00")).toBeInTheDocument();
    expect(screen.getByText("Net")).toBeInTheDocument();
    expect(screen.getByText("-$53.50")).toBeInTheDocument();
  });

  it("T8b each figure sits beside its own label (a swapped writtenOff and reinstated would fail)", () => {
    mockReport = report({
      writtenOff: 53.5,
      reinstated: 107,
      net: -53.5,
      preTax: -50,
      salesTax: -3.5,
    });
    renderWithProviders(<BadDebtsReport ui={ui} />);

    const amountOf = (label: string) =>
      within(screen.getByText(label).parentElement as HTMLElement).getByText(/\$/).textContent;
    expect(amountOf("Written off")).toBe("$53.50");
    expect(amountOf("Write-off taken back")).toBe("$107.00");
    expect(amountOf("Net")).toBe("-$53.50");
    expect(amountOf("Sales tax in written-off balances")).toBe("-$3.50");
  });

  it("T9 the totals list is named for screen readers", () => {
    mockReport = report({ writtenOff: 107, reinstated: 0, net: 107, preTax: 100, salesTax: 7 });
    renderWithProviders(<BadDebtsReport ui={ui} />);

    expect(
      screen.getByRole("group", { name: "Write-off activity, all dates" }),
    ).toBeInTheDocument();
  });

  it("T10 the totals list is hidden when every figure is 0 and shown when any is not", () => {
    mockReport = report({ writtenOff: 0, reinstated: 0, net: 0, preTax: 0, salesTax: 0 });
    const { unmount } = renderWithProviders(<BadDebtsReport ui={ui} />);
    expect(screen.queryByTestId("bad-debt-period-totals")).not.toBeInTheDocument();
    unmount();

    // Written off and reinstated in full: net is 0, but the list still shows both lines.
    mockReport = report({ writtenOff: 100, reinstated: 100, net: 0, preTax: 0, salesTax: 0 });
    renderWithProviders(<BadDebtsReport ui={ui} />);
    expect(screen.getByTestId("bad-debt-period-totals")).toBeInTheDocument();
    expect(screen.getByText("Write-off taken back")).toBeInTheDocument();
  });

  it("T11 a sales tax figure alone still shows the list, with its one line", () => {
    mockReport = report({ writtenOff: 0, reinstated: 0, net: 0, preTax: 0, salesTax: 7 });
    renderWithProviders(<BadDebtsReport ui={ui} />);

    expect(screen.getByTestId("bad-debt-period-totals")).toBeInTheDocument();
    expect(screen.getByText("Sales tax in written-off balances")).toBeInTheDocument();
    expect(screen.getByText("$7.00")).toBeInTheDocument();
    expect(screen.queryByText("Write-off taken back")).not.toBeInTheDocument();
  });

  it("T12 the totals are captioned as all-dates figures and set apart from Total Bad Debts", () => {
    mockReport = report({ writtenOff: 107, reinstated: 0, net: 107, preTax: 100, salesTax: 7 });
    renderWithProviders(<BadDebtsReport ui={ui} />);

    expect(screen.getByText("Write-off activity, all dates")).toBeInTheDocument();
    expect(screen.getByText("The figures below add up every dated write-off.")).toBeInTheDocument();
    expect(screen.queryByText(/Total Bad Debts is what/)).not.toBeInTheDocument();
  });

  it("T12b with rows and write-offs taken back the footnote names both", () => {
    mockReport = report(
      { writtenOff: 53.5, reinstated: 107, net: -53.5, preTax: -50, salesTax: -3.5 },
      [row("2026-01-02T00:00:00.000Z")],
    );
    renderWithProviders(<BadDebtsReport ui={ui} />);

    expect(
      screen.getByText(
        "Total Bad Debts is what's still unpaid on written-off invoices. The figures below add up every dated write-off and each one taken back.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(UNDATED_NOTE)).not.toBeInTheDocument();
  });

  it("T12c the undated-row note shows only when a listed row has no date", () => {
    mockReport = report({ writtenOff: 107, reinstated: 0, net: 107, preTax: 100, salesTax: 7 }, [
      row(null),
    ]);
    renderWithProviders(<BadDebtsReport ui={ui} />);

    expect(screen.getByText(new RegExp(UNDATED_NOTE.replace(".", "\\.")))).toBeInTheDocument();
  });
});
