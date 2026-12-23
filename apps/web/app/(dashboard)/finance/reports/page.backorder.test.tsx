import * as React from "react";
import { renderWithProviders, screen } from "@/test-utils/render";
import FinanceReportsPage from "./page";

/** W-2476: Finance > Reports lists "Backorders" and opens the report, which takes the page's date range. */
let search = "report=backorder&from=2026-06-01&to=2026-06-30";
const useBackorderReport = jest.fn();
jest.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(search),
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
  useBackorderReport: (...a: unknown[]) => useBackorderReport(...a),
}));

beforeEach(() => {
  useBackorderReport.mockImplementation(() => ({
    data: { rows: [], truncated: false },
    isLoading: false,
    isFetching: false,
    isError: false,
    refetch: jest.fn(),
  }));
});

describe("W-2476: Backorders on the reports page", () => {
  it("is listed in the report picker", () => {
    renderWithProviders(<FinanceReportsPage />);
    expect(screen.getAllByText("Backorders").length).toBeGreaterThan(0);
  });

  it("opens the report with the page's date range", () => {
    renderWithProviders(<FinanceReportsPage />);
    expect(screen.getByText("No backordered lines in this period")).toBeInTheDocument();
    expect(useBackorderReport).toHaveBeenCalledWith(
      expect.objectContaining({ from: "2026-06-01", to: "2026-06-30", status: "live" }),
    );
  });
});
