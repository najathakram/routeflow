import * as React from "react";
import userEvent from "@testing-library/user-event";
import { renderWithProviders, screen } from "@/test-utils/render";
import RegulatedSectionPage from "./page";

/**
 * W-1904: Prepare filing offers the last completed period on the business's own day, and waits for it.
 * The clock is pinned to 2027-01-01T03:00Z while the business day is 2026-12-31 (an evening west of UTC).
 */
let mockDay: string | undefined;
let mockCadence = "MONTHLY";
const mockMutate = jest.fn();

jest.mock("next/navigation", () => ({ useParams: () => ({ categoryId: "tobacco" }) }));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
jest.mock("@/lib/tenant-timezone", () => ({ useTenantToday: () => mockDay }));
jest.mock("./_components/CompliancePackPanel", () => ({ CompliancePackPanel: () => null }));
jest.mock("@/components/RegulatedFilingsTable", () => ({ RegulatedFilingsTable: () => null }));
jest.mock("@/components/RegulatedReportPanel", () => ({ RegulatedReportPanel: () => null }));
jest.mock("@/app/(dashboard)/_components/gates/PlanGates", () => ({ LockedPage: () => null }));
jest.mock("@/lib/api/tobacco", () => ({
  TOBACCO_ADDON: "tobacco_dealer",
  useTenantAddons: () => ({ data: { addons: ["tobacco_dealer"] }, isLoading: false }),
}));
jest.mock("@/lib/api/tracked-categories", () => ({
  useTrackedCategory: () => ({
    data: {
      id: "tobacco",
      name: "Tobacco",
      reportCadence: mockCadence,
      invoiceTreatment: "STANDARD",
    },
    isLoading: false,
  }),
  useTrackedSubcategories: () => ({ data: [] }),
  useRegulatedFilings: () => ({ data: [] }),
  usePrepareFiling: () => ({ mutate: mockMutate, isPending: false }),
  useRegulatedLedger: () => ({ data: undefined, isLoading: false }),
  fetchRegulatedFilingUrl: jest.fn(),
}));

beforeEach(() => {
  mockMutate.mockReset();
  mockCadence = "MONTHLY";
  mockDay = "2026-12-31";
  jest.useFakeTimers({ doNotFake: ["setTimeout", "setInterval", "queueMicrotask", "nextTick"] });
  jest.setSystemTime(new Date("2027-01-01T03:00:00Z"));
});
afterEach(() => jest.useRealTimers());

const prepareButton = () => screen.getByRole("button", { name: /prepare/i });

describe("Prepare filing period (W-1904)", () => {
  it("posts the month before the business's current month, not the UTC one", async () => {
    renderWithProviders(<RegulatedSectionPage />);
    await userEvent.setup({ advanceTimers: jest.advanceTimersByTime }).click(prepareButton());
    expect(mockMutate).toHaveBeenCalledTimes(1);
    expect(mockMutate.mock.calls[0][0]).toMatchObject({
      cadence: "MONTHLY",
      year: 2026,
      index: 11,
    });
  });

  it("ANNUAL posts the year before the business's year", async () => {
    mockCadence = "ANNUAL";
    renderWithProviders(<RegulatedSectionPage />);
    await userEvent.setup({ advanceTimers: jest.advanceTimersByTime }).click(prepareButton());
    expect(mockMutate.mock.calls[0][0]).toMatchObject({ cadence: "ANNUAL", year: 2025, index: 1 });
  });

  it("is disabled and sends nothing until the business day is known", async () => {
    mockDay = undefined;
    renderWithProviders(<RegulatedSectionPage />);
    expect(prepareButton()).toBeDisabled();
    await userEvent.setup({ advanceTimers: jest.advanceTimersByTime }).click(prepareButton());
    expect(mockMutate).not.toHaveBeenCalled();
  });
});
