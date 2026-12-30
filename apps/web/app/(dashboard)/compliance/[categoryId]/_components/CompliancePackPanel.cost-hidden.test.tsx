import * as React from "react";
import { fireEvent, renderWithProviders, screen, within } from "@/test-utils/render";
import { CostPage } from "@/test-utils/cost-page";
import { CompliancePackPanel } from "./CompliancePackPanel";

/** Value fields in the tobacco pack need cost permission; quantity, sales and tax stay. */
let mockDenied: string[] = [];
jest.mock("@/lib/tenant-timezone", () => ({
  useTenantTimeZoneQuery: () => ({ zone: "America/Chicago", isError: false, retry: jest.fn() }),
  useTenantTimeZone: () => "America/Chicago",
  useTenantToday: () => "2026-12-31",
  useOnTenantToday: () => "2026-12-31",
}));
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useAuth: () => ({ user: { role: "OPERATOR" } }),
}));
jest.mock("@/lib/api/my-permissions", () => ({
  useDeniedGroupsState: () => ({ denied: mockDenied, pending: false }),
  usePermissionsReadFailed: () => false,
}));
const REPORT = {
  id: "r1",
  periodYear: 2026,
  periodMonth: 11,
  status: "GENERATED",
  generationCount: 1,
  totalPurchaseValue: "777.00",
  totalSalesValue: "555.00",
  totalTaxCollected: "44.00",
  endingStockValue: "333.00",
  generatedAt: "2026-12-01T00:00:00.000Z",
};
jest.mock("@/lib/api/tobacco", () => ({
  useTobaccoInventory: () => ({ data: [], isLoading: false }),
  useTobaccoReports: () => ({ data: [REPORT], isLoading: false }),
  useTobaccoSettings: () => ({ data: undefined, isLoading: false }),
  useUpdateTobaccoSettings: () => ({ mutate: jest.fn(), isPending: false }),
  useGenerateTobaccoReport: () => ({ mutate: jest.fn(), isPending: false }),
  fetchTobaccoReportUrl: jest.fn(),
  useTobaccoPurchases: () => ({ data: [], isLoading: false }),
  useTobaccoSales: () => ({ data: [], isLoading: false }),
}));

beforeEach(() => {
  mockDenied = [];
});

describe("Tobacco pack without cost permission", () => {
  it("costVisible false: values show the HiddenCost dash and Generate, CSV and PDF are hidden", () => {
    mockDenied = ["PRICING"];
    renderWithProviders(<CompliancePackPanel categoryId="tobacco" />);
    const row = screen.getByText("2026-11").closest("tr")!;
    expect(within(row).getByText("$555.00")).toBeInTheDocument();
    expect(within(row).getByText("$44.00")).toBeInTheDocument();
    expect(within(row).queryByText("$777.00")).not.toBeInTheDocument();
    expect(within(row).queryByText("$333.00")).not.toBeInTheDocument();
    expect(within(row).queryByText("$0.00")).not.toBeInTheDocument();
    expect(within(row).getAllByText("Cost hidden").length).toBe(2);
    expect(screen.queryByRole("button", { name: /Generate/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /CSV/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /PDF/ })).not.toBeInTheDocument();
  });

  it("with cost permission the values and the buttons are there", () => {
    renderWithProviders(<CompliancePackPanel categoryId="tobacco" />);
    expect(screen.getByText("$777.00")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Generate/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /CSV/ })).toBeInTheDocument();
  });

  it("W-3689: the eye hides the values and the files that hold them; Generate stays", () => {
    const { container } = renderWithProviders(
      <CostPage>
        <CompliancePackPanel categoryId="tobacco" />
      </CostPage>,
    );
    expect(container.innerHTML).toContain("$555.00");
    expect(container.innerHTML).not.toMatch(/777\.00|333\.00/);
    expect(screen.queryByRole("button", { name: /CSV|PDF/ })).toBeNull();
    expect(screen.getByRole("button", { name: /Generate/ })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Show cost" }));
    expect(screen.getByText("$777.00")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /CSV/ })).toBeInTheDocument();
  });
});
