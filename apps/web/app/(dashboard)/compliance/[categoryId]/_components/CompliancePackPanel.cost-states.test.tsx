import * as React from "react";
import { renderWithProviders, screen, within } from "@/test-utils/render";
import { CompliancePackPanel } from "./CompliancePackPanel";

/**
 * W-2234 PR1 round 1: a withheld tobacco value is never printed as $0.00. While the permission read is pending or
 * after it failed the panel cannot know the caller's rights, so it reads as hidden (the server refuses either way).
 */
type Perm = { denied: string[]; pending: boolean; failed: boolean };
let mockPerm: Perm = { denied: [], pending: false, failed: false };
let mockReports: Array<Record<string, unknown>> = [];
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
  // The old hook: [] while pending or failed (this is the bug the tests below pin).
  useDeniedGroups: () => mockPerm.denied,
  useDeniedGroupsState: () => ({ denied: mockPerm.denied, pending: mockPerm.pending }),
  usePermissionsReadFailed: () => mockPerm.failed,
}));
jest.mock("@/lib/api/tobacco", () => ({
  useTobaccoInventory: () => ({ data: [], isLoading: false }),
  useTobaccoReports: () => ({ data: mockReports, isLoading: false }),
  useTobaccoSettings: () => ({ data: undefined, isLoading: false }),
  useUpdateTobaccoSettings: () => ({ mutate: jest.fn(), isPending: false }),
  useGenerateTobaccoReport: () => ({ mutate: jest.fn(), isPending: false }),
  fetchTobaccoReportUrl: jest.fn(),
  useTobaccoPurchases: () => ({ data: [], isLoading: false }),
  useTobaccoSales: () => ({ data: [], isLoading: false }),
}));

const REAL = {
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
const NULLED = { ...REAL, totalPurchaseValue: null, endingStockValue: null };

beforeEach(() => {
  mockPerm = { denied: [], pending: false, failed: false };
  mockReports = [NULLED];
});

function expectWithheld() {
  const row = screen.getByText("2026-11").closest("tr")!;
  expect(within(row).queryByText("$0.00")).not.toBeInTheDocument();
  expect(within(row).getAllByText("Cost hidden").length).toBe(2);
  expect(screen.queryByRole("button", { name: /Generate/ })).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: /CSV/ })).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: /PDF/ })).not.toBeInTheDocument();
}

describe("Tobacco pack values while the caller's rights are unknown or denied", () => {
  it("(a) permission read pending: dash, no $0.00, no buttons", () => {
    mockPerm = { denied: [], pending: true, failed: false };
    renderWithProviders(<CompliancePackPanel categoryId="tobacco" />);
    expectWithheld();
  });

  it("(b) permission read failed: dash, no $0.00, no buttons", () => {
    mockPerm = { denied: [], pending: false, failed: true };
    renderWithProviders(<CompliancePackPanel categoryId="tobacco" />);
    expectWithheld();
  });

  it("(c) PRICING denied with null values: dash, no $0.00, no buttons", () => {
    mockPerm = { denied: ["PRICING"], pending: false, failed: false };
    renderWithProviders(<CompliancePackPanel categoryId="tobacco" />);
    expectWithheld();
  });

  it("(d) allowed: the real formatted value and the buttons show", () => {
    mockReports = [REAL];
    renderWithProviders(<CompliancePackPanel categoryId="tobacco" />);
    expect(screen.getByText("$777.00")).toBeInTheDocument();
    expect(screen.getByText("$333.00")).toBeInTheDocument();
    expect(screen.queryByText("Cost hidden")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Generate/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /CSV/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /PDF/ })).toBeInTheDocument();
  });
});
