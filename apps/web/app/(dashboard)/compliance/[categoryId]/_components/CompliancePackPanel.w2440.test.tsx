import * as React from "react";
import userEvent from "@testing-library/user-event";
import { renderWithProviders, screen } from "@/test-utils/render";
import { CompliancePackPanel } from "./CompliancePackPanel";
import { viewAsZone } from "@/test-utils/viewer-zone";

viewAsZone("America/Chicago");

// W-2440: a purchase dated by a chosen day (exactly 00:00:00.000Z) keeps that day; a real moment reads as the
// viewer's local day; date only, no time.
jest.mock("@/lib/tenant-timezone", () => ({
  useTenantTimeZoneQuery: () => ({ zone: "America/Chicago", isError: false, retry: jest.fn() }),
  useTenantTimeZone: () => "America/Chicago",
  useTenantToday: () => "2026-12-31",
  useOnTenantToday: (cb: (day: string) => void) => {
    const R = require("react");
    R.useEffect(() => cb("2026-12-31"), []);
  },
}));
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useAuth: () => ({ user: { role: "OPERATOR" } }),
}));
jest.mock("@/lib/api/my-permissions", () => ({
  useDeniedGroups: () => [],
  useDeniedGroupsState: () => ({ denied: [], pending: false }),
  usePermissionsReadFailed: () => false,
}));
const purchase = (id: string, date: string) => ({
  id,
  date,
  product: { name: "Acme Soda" },
  supplier: { name: "Acme Supply", tobaccoLicenseNo: null },
  reference: id,
  quantity: 5,
  unitCost: "1.00",
  value: "5.00",
});
jest.mock("@/lib/api/tobacco", () => ({
  useTobaccoInventory: () => ({ data: [], isLoading: false }),
  useTobaccoReports: () => ({ data: [], isLoading: false }),
  useTobaccoSettings: () => ({ data: undefined, isLoading: false }),
  useUpdateTobaccoSettings: () => ({ mutate: jest.fn(), isPending: false }),
  useGenerateTobaccoReport: () => ({ mutate: jest.fn(), isPending: false }),
  fetchTobaccoReportUrl: jest.fn(),
  useTobaccoPurchases: () => ({
    data: [
      purchase("chosen", "2026-11-01T00:00:00.000Z"),
      purchase("moment", "2026-11-04T02:30:00.000Z"),
    ],
    isLoading: false,
  }),
  useTobaccoSales: () => ({ data: [], isLoading: false }),
}));

it("the purchases row keeps a chosen day and reads a moment as the local day, no time", async () => {
  renderWithProviders(<CompliancePackPanel categoryId="tobacco" />);
  await userEvent.click(screen.getByRole("tab", { name: "Purchases" }));
  const chosen = screen.getByText("chosen").closest("tr") as HTMLElement;
  const moment = screen.getByText("moment").closest("tr") as HTMLElement;
  expect(chosen.querySelectorAll("td")[0]).toHaveTextContent(/^Nov 1, 2026$/);
  expect(moment.querySelectorAll("td")[0]).toHaveTextContent(/^Nov 3, 2026$/);
});
