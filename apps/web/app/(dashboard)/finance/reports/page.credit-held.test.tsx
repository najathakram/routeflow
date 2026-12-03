import * as React from "react";
import { renderWithProviders, screen, within } from "@/test-utils/render";
import FinanceReportsPage from "./page";

/**
 * W-1473 C7: Finance > Reports lists "Customer credit held" and shows the server's figures as they come: per-customer
 * advances + credit notes, the total, "As of" the time read, the liability label, and no date range.
 */
let mockReport: unknown = null;
jest.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams("report=customer-credit-held"),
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
  useCustomerCreditHeld: () => ({
    data: mockReport,
    isLoading: false,
    isFetching: false,
    isError: false,
    refetch: jest.fn(),
  }),
}));

const REPORT = {
  asOf: "2026-12-02T17:00:00.000Z",
  rows: [
    {
      customerId: "c-beta",
      businessName: "Beta Market",
      notes: 0.2,
      advances: 200.1,
      total: 200.3,
    },
    { customerId: "c-acme", businessName: "Acme Foods", notes: 50, advances: 100, total: 150 },
  ],
  totals: { notes: 50.2, advances: 300.1, total: 350.3 },
};

describe("W-1473 C7: Customer credit held report", () => {
  beforeEach(() => {
    mockReport = REPORT;
  });

  it("shows each customer's advances, notes and credit held, and the server's total", () => {
    renderWithProviders(<FinanceReportsPage />);
    const table = screen.getByRole("table");
    const acme = within(table).getByText("Acme Foods").closest("tr")!;
    expect(within(acme).getByText("$100.00")).toBeInTheDocument();
    expect(within(acme).getByText("$50.00")).toBeInTheDocument();
    expect(within(acme).getByText("$150.00")).toBeInTheDocument();
    expect(screen.getByTestId("credit-held-total")).toHaveTextContent("$350.30");
    expect(within(acme).getByText("Acme Foods").closest("a")).toHaveAttribute(
      "href",
      "/customers/c-acme",
    );
  });

  it("says it is a liability and when the balances were read, with no date range", () => {
    renderWithProviders(<FinanceReportsPage />);
    expect(
      screen.getByText(/A liability: money customers hold with you as credit/),
    ).toBeInTheDocument();
    expect(screen.getByTestId("credit-held-as-of")).toHaveTextContent(/As of .*2026/);
    expect(screen.queryByLabelText(/^from$/i)).not.toBeInTheDocument();
  });

  it("an empty report says no customer holds credit", () => {
    mockReport = { asOf: REPORT.asOf, rows: [], totals: { notes: 0, advances: 0, total: 0 } };
    renderWithProviders(<FinanceReportsPage />);
    expect(screen.getByText("No customer holds credit")).toBeInTheDocument();
  });

  it("is listed in the report picker", () => {
    renderWithProviders(<FinanceReportsPage />);
    expect(screen.getAllByText("Customer credit held").length).toBeGreaterThan(0);
  });
});
