import * as React from "react";
import { renderWithProviders, screen } from "@/test-utils/render";
import RegulatedSectionPage from "./page";

/**
 * W-1891: while the tenant day is unknown the year-to-date cards and the chart title say "—",
 * never a made-up 0.00 or an empty "()".
 */
let mockDay: string | undefined;

jest.mock("next/navigation", () => ({ useParams: () => ({ categoryId: "tobacco" }) }));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
jest.mock("@/lib/tenant-timezone", () => ({ useTenantToday: () => mockDay }));
jest.mock("./_components/CompliancePackPanel", () => ({ CompliancePackPanel: () => null }));
jest.mock("@/components/RegulatedFilingsTable", () => ({ RegulatedFilingsTable: () => null }));
jest.mock("@/components/RegulatedReportPanel", () => ({ RegulatedReportPanel: () => null }));
jest.mock("@/app/(dashboard)/_components/gates/PlanGates", () => ({
  LockedPage: () => null,
}));
jest.mock("@/lib/api/tobacco", () => ({
  TOBACCO_ADDON: "tobacco_dealer",
  useTenantAddons: () => ({ data: { addons: ["tobacco_dealer"] }, isLoading: false }),
}));
jest.mock("@/lib/api/tracked-categories", () => ({
  useTrackedCategory: () => ({
    data: {
      id: "tobacco",
      name: "Tobacco",
      reportCadence: "MONTHLY",
      invoiceTreatment: "STANDARD",
    },
    isLoading: false,
  }),
  useTrackedSubcategories: () => ({ data: [] }),
  useRegulatedFilings: () => ({ data: [] }),
  usePrepareFiling: () => ({ mutateAsync: jest.fn(), isPending: false }),
  useRegulatedLedger: () => ({ data: undefined, isLoading: false }),
  fetchRegulatedFilingUrl: jest.fn(),
}));

describe("compliance section page before the tenant day is known (W-1891)", () => {
  it("shows a dash, not 0.00 or an empty year, until the tenant day is known", () => {
    mockDay = undefined;
    renderWithProviders(<RegulatedSectionPage />);
    expect(screen.getByText("Monthly Net Sales vs Tax (—)")).toBeInTheDocument();
    expect(screen.queryByText("()")).not.toBeInTheDocument();
    expect(screen.getAllByText("—")).toHaveLength(2);
    expect(screen.queryByText(/0\.00/)).not.toBeInTheDocument();
  });
});
