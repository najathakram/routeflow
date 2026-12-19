import * as React from "react";
import { renderWithProviders, screen, waitFor } from "@/test-utils/render";
import FinanceReportsPage from "../page";

/** Profit & loss is a cost report: it leaves the menu for staff without cost permission. */
let mockDenied: string[] = [];
let search = "report=profit-loss";
const replace = jest.fn();
jest.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(search),
  useRouter: () => ({ push: jest.fn(), replace }),
  usePathname: () => "/finance/reports",
}));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
jest.mock("@/lib/api/addons", () => ({
  ...jest.requireActual("@/lib/api/addons"),
  useFleetAccess: () => ({ fleet: true, loading: false }),
}));
jest.mock("@/lib/api/my-permissions", () => ({
  useDeniedGroupsState: () => ({ denied: mockDenied, pending: false }),
}));
jest.mock("@/lib/api-client", () => ({
  ...jest.requireActual("@/lib/api-client"),
  apiClient: { get: jest.fn().mockResolvedValue({ data: [] }), post: jest.fn() },
}));

const PL_DESCRIPTION = "Revenue, COGS, and expenses for a period";

beforeEach(() => {
  mockDenied = [];
  search = "report=profit-loss";
  replace.mockClear();
});

describe("Finance reports menu without cost permission", () => {
  it("PRICING-off: profit-loss absent from the menu and a direct link falls back to the default report", async () => {
    mockDenied = ["PRICING"];
    renderWithProviders(<FinanceReportsPage />);
    expect(screen.queryByText(PL_DESCRIPTION)).not.toBeInTheDocument();
    expect(document.querySelector('option[value="profit-loss"]')).toBeNull();
    expect(screen.getAllByText("Cash Flow").length).toBeGreaterThan(0);
    await waitFor(() => expect(replace).toHaveBeenCalled());
    expect(String(replace.mock.calls[0][0])).toContain("report=sales-by-customer");
  });

  it("with cost permission it is listed and opens", () => {
    renderWithProviders(<FinanceReportsPage />);
    expect(screen.getAllByText(PL_DESCRIPTION).length).toBeGreaterThan(0);
    expect(document.querySelector('option[value="profit-loss"]')).not.toBeNull();
    expect(replace).not.toHaveBeenCalled();
  });
});
