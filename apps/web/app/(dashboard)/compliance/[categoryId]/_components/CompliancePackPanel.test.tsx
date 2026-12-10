import * as React from "react";
import userEvent from "@testing-library/user-event";
import { renderWithProviders, screen } from "@/test-utils/render";
import { CompliancePackPanel } from "./CompliancePackPanel";

/**
 * W-1891: the report month defaults come from the tenant's own day (the clock the server judges the
 * month with), not the UTC clock. At 2027-01-01T03:00Z a Chicago tenant is still on 2026-12-31.
 */
let mockDay: string | undefined;
const mockGenerate = jest.fn();

jest.mock("@/lib/tenant-timezone", () => ({
  useTenantTimeZoneQuery: () => ({ zone: "America/Chicago", isError: false, retry: jest.fn() }),
  useTenantTimeZone: () => "America/Chicago",
  useTenantToday: () => mockDay,
  useOnTenantToday: () => mockDay,
}));
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useAuth: () => ({ user: { role: "OPERATOR" } }),
}));
jest.mock("@/lib/api/tobacco", () => ({
  useTobaccoInventory: () => ({ data: [], isLoading: false }),
  useTobaccoReports: () => ({ data: [], isLoading: false }),
  useTobaccoSettings: () => ({ data: undefined, isLoading: false }),
  useUpdateTobaccoSettings: () => ({ mutate: jest.fn(), isPending: false }),
  useGenerateTobaccoReport: () => ({ mutate: mockGenerate, isPending: false }),
  fetchTobaccoReportUrl: jest.fn(),
  useTobaccoPurchases: () => ({ data: [], isLoading: false }),
  useTobaccoSales: () => ({ data: [], isLoading: false }),
}));

beforeEach(() => {
  jest.useFakeTimers({ doNotFake: ["nextTick", "setImmediate", "setTimeout", "setInterval"] });
  jest.setSystemTime(new Date("2027-01-01T03:00:00.000Z"));
  mockGenerate.mockReset();
});
afterEach(() => jest.useRealTimers());

const generateButton = () => screen.getByRole("button", { name: /Generate/ });

describe("Reports tab month default (W-1891)", () => {
  it("Generate defaults to the tenant's last completed month", async () => {
    mockDay = "2026-12-31";
    renderWithProviders(<CompliancePackPanel categoryId="tobacco" />);
    await userEvent.click(generateButton());
    expect(mockGenerate.mock.calls[0]?.[0]).toEqual({ year: 2026, month: 11 });
  });

  it("Generate is disabled until the tenant zone is known", () => {
    mockDay = undefined;
    renderWithProviders(<CompliancePackPanel categoryId="tobacco" />);
    expect(generateButton()).toBeDisabled();
  });

  it("keeps Generate shut when the zone read failed, even after a month is typed", async () => {
    mockDay = undefined;
    renderWithProviders(<CompliancePackPanel categoryId="tobacco" />);
    const month = document.querySelector<HTMLInputElement>('input[type="month"]')!;
    expect(month).toBeDisabled();
    await userEvent.type(month, "2026-12");
    expect(generateButton()).toBeDisabled();
    await userEvent.click(generateButton());
    expect(mockGenerate).not.toHaveBeenCalled();
  });
});
