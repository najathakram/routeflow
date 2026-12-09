import * as React from "react";
import { fireEvent, renderWithProviders, screen } from "@/test-utils/render";
import DashboardPage from "./page";

/**
 * W-1497 B2: each dashboard widget sits in its own frame. A widget that throws shows its own error and Try again and the
 * rest of the page still renders; a failed finance read gives AR aging its own error line instead of an endless skeleton.
 */
jest.mock("@/components/PwaInstallPrompt", () => ({ PwaInstallPrompt: () => null }));
jest.mock("next/navigation", () => ({
  ...jest.requireActual("next/navigation"),
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), prefetch: jest.fn() }),
  usePathname: () => "/dashboard",
}));
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useAuth: () => ({ user: { id: "u1", role: "TENANT_ADMIN", tenantSlug: "acme" } }),
}));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
jest.mock("@/lib/tenant-features", () => ({
  useTenantFeatures: () => ({ isLoading: false, data: { capabilities: {} } }),
}));
jest.mock("@/lib/api/addons", () => ({
  useRoutesAccess: () => ({ enabled: false, resolved: true }),
  useDeliveryAccess: () => ({ enabled: false, resolved: true }),
}));
jest.mock("@/lib/stock-label", () => ({ unitsLabel: () => "" }));

const mockGet = jest.fn();
jest.mock("@/lib/api-client", () => ({
  ...jest.requireActual("@/lib/api-client"),
  apiClient: { get: (...a: unknown[]) => mockGet(...a) },
}));
const q = () => ({ data: { data: [], meta: { total: 0 } }, isLoading: false, isError: false });
let throwUrgent = false;
let financeFails = false;
const mockFinanceRefetch = jest.fn();
jest.mock("@/lib/api/orders", () => ({
  useOrders: (p?: { urgent?: boolean }) => {
    if (throwUrgent && p?.urgent) throw new Error("urgent tile exploded");
    return q();
  },
}));
jest.mock("@/lib/api/finance", () => ({
  useFinanceDashboard: () =>
    financeFails
      ? { data: undefined, isLoading: false, isError: true, refetch: mockFinanceRefetch }
      : {
          data: { summaryTable: { today: { sales: 0 } }, arAging: null },
          isLoading: false,
          isError: false,
        },
}));
jest.mock("@/lib/api/invoices", () => ({ useInvoices: () => q() }));
jest.mock("@/lib/api/routes", () => ({ useRouteRuns: () => q() }));
jest.mock("@/lib/api/drivers", () => ({ useDrivers: () => q() }));
jest.mock("@/lib/api/products", () => ({ useProducts: () => q() }));

beforeEach(() => {
  throwUrgent = false;
  financeFails = false;
  mockFinanceRefetch.mockReset();
  mockGet.mockReset();
  mockGet.mockImplementation((url: string) =>
    Promise.resolve({
      data:
        url === "/settings"
          ? { businessName: "Acme Foods", ownerName: "Jane", timezone: "America/Chicago" }
          : url === "/users/me/permissions"
            ? {
                role: "TENANT_ADMIN",
                isAccountAdmin: false,
                groups: [],
                version: 1,
                mode: "shadow",
              }
            : {},
    }),
  );
});

describe("Dashboard: one widget failing never takes the page down", () => {
  it("a throwing widget shows its own Try again and the rest render", async () => {
    throwUrgent = true;
    jest.spyOn(console, "error").mockImplementation(() => {});
    renderWithProviders(<DashboardPage />);
    expect(await screen.findByText(/Couldn.t load Urgent orders/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /try again|retry/i })).toBeInTheDocument();
    // the rest of the page is still there
    expect(screen.getByTestId("dashboard-stats")).toBeInTheDocument();
    expect(screen.getByText("Recent orders")).toBeInTheDocument();
  });

  it("a failed finance read shows AR aging's own error line, not a skeleton", async () => {
    financeFails = true;
    renderWithProviders(<DashboardPage />);
    expect(await screen.findByText(/Couldn.t load AR aging/)).toBeInTheDocument();
    expect(screen.queryByTestId("list-skeleton")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /try again|retry/i }));
    expect(mockFinanceRefetch).toHaveBeenCalledTimes(1);
  });
});
