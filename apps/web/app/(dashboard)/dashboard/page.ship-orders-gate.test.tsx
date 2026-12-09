import * as React from "react";
import { renderWithProviders, screen } from "@/test-utils/render";
import DashboardPage from "./page";

/**
 * W-1497 B1 fix round 4: a SHIPPING account without the ORDERS group sends no /orders read from the ship cards and
 * draws neither the ship cards nor their reserved slots. With ORDERS allowed they render. Harness as
 * page.ship-slots.test.tsx; the order reads' options are captured.
 */
jest.mock("@/components/PwaInstallPrompt", () => ({ PwaInstallPrompt: () => null }));
jest.mock("next/navigation", () => ({
  ...jest.requireActual("next/navigation"),
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), prefetch: jest.fn() }),
  usePathname: () => "/dashboard",
}));
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useAuth: () => ({ user: { role: "OPERATOR", canActAsDriver: true, tenantSlug: "acme" } }),
}));
jest.mock("@/lib/tenant-cookie", () => ({ getTenantCookie: () => "acme-cookie" }));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
let capsLoading = false;
jest.mock("@/lib/tenant-features", () => ({
  useTenantFeatures: () => ({
    isLoading: capsLoading,
    data: capsLoading
      ? undefined
      : {
          capabilities: {
            fulfilment: {
              methods: ["SHIP"],
              staffDefault: "SHIP",
              portalMethods: [],
              portalDefault: null,
              counter: "off",
              fleet: false,
              staffOpensAs: "order",
              consistent: true,
            },
          },
        },
  }),
}));
jest.mock("@/lib/api/addons", () => ({
  useRoutesAccess: () => ({ enabled: false, resolved: true }),
  useDeliveryAccess: () => ({ enabled: false, resolved: true }),
}));
let mockDenied: string[] = [];
jest.mock("@/lib/api/counter-sale", () => ({
  useCounterSaleGate: () => ({
    deniedGroups: mockDenied,
    showButton: false,
    mayUseTill: true,
    permsKnown: true,
    permsFailed: false,
    capability: undefined,
  }),
}));
jest.mock("@/lib/stock-label", () => ({ unitsLabel: () => "" }));
jest.mock("@/lib/api-client", () => ({
  ...jest.requireActual("@/lib/api-client"),
  apiClient: { get: jest.fn().mockResolvedValue({ data: { timezone: "America/New_York" } }) },
}));
const q = (data: unknown) => ({ data, isLoading: false, isError: false });
const list = { data: [], meta: { total: 0 } };
const mockUseOrders = jest.fn((..._a: unknown[]) => q(list));
jest.mock("@/lib/api/orders", () => ({ useOrders: (...a: unknown[]) => mockUseOrders(...a) }));
jest.mock("@/lib/api/finance", () => ({
  useFinanceDashboard: () =>
    q({ summaryTable: { today: { sales: 0 } }, arAging: { total: "0", current: "0" } }),
}));
jest.mock("@/lib/api/invoices", () => ({ useInvoices: () => q(list) }));
jest.mock("@/lib/api/routes", () => ({ useRouteRuns: () => q(list) }));
jest.mock("@/lib/api/drivers", () => ({ useDrivers: () => q(list) }));
jest.mock("@/lib/api/products", () => ({ useProducts: () => q(list) }));

const SHIP_LABELS = ["Ready to ship", "Shipped, no tracking", "Shipped this week"];
const enabledReads = () =>
  mockUseOrders.mock.calls.filter(
    (c) => (c[1] as { enabled?: boolean } | undefined)?.enabled === true,
  );

beforeEach(() => {
  window.localStorage.clear();
  mockUseOrders.mockClear();
  mockDenied = [];
  capsLoading = false;
});

describe("W-1497 B1 ship cards follow the ORDERS gate", () => {
  it("SHIP account, ORDERS denied: no /orders query enabled, no ship cards", () => {
    mockDenied = ["ORDERS"];
    renderWithProviders(<DashboardPage />);
    expect(enabledReads()).toHaveLength(0);
    SHIP_LABELS.forEach((l) => expect(screen.queryByText(l)).not.toBeInTheDocument());
  });

  it("SHIP account, ORDERS denied, capabilities loading on a SHIP hint: no ship skeletons", () => {
    window.localStorage.setItem("rf-ship-caps:acme-cookie", "1");
    capsLoading = true;
    mockDenied = ["ORDERS"];
    renderWithProviders(<DashboardPage />);
    expect(screen.queryAllByTestId("ship-stat-skeleton")).toHaveLength(0);
  });

  it("SHIP account, ORDERS allowed: the ship cards render and their reads are enabled", () => {
    renderWithProviders(<DashboardPage />);
    SHIP_LABELS.forEach((l) => expect(screen.getByText(l)).toBeInTheDocument());
    expect(enabledReads().length).toBeGreaterThan(0);
  });

  it("SHIP account, ORDERS allowed, capabilities loading on a SHIP hint: three ship skeletons", () => {
    window.localStorage.setItem("rf-ship-caps:acme-cookie", "1");
    capsLoading = true;
    renderWithProviders(<DashboardPage />);
    expect(screen.getAllByTestId("ship-stat-skeleton")).toHaveLength(3);
  });
});
