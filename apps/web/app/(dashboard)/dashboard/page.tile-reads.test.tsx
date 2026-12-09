import * as React from "react";
import { renderWithProviders, screen } from "@/test-utils/render";
import DashboardPage from "./page";

/**
 * W-1497 B1: a dashboard read is sent only when its widget is drawn AND the person may use it. Each hook's options are
 * captured; "live" means the call was made without `enabled: false` (react-query's default is enabled). Harness as
 * page.customer-role.test.tsx.
 */
jest.mock("@/components/PwaInstallPrompt", () => ({ PwaInstallPrompt: () => null }));
jest.mock("next/navigation", () => ({
  ...jest.requireActual("next/navigation"),
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), prefetch: jest.fn() }),
  usePathname: () => "/dashboard",
}));
let authUser: { id: string; role: string; tenantSlug: string } = {
  id: "u1",
  role: "OPERATOR",
  tenantSlug: "acme",
};
let mockRoutesOn = true;
let mockDenied: string[] = [];
type Seen = { enabled?: boolean } | undefined;
const mockSeen: Record<string, Seen[]> = {
  finance: [],
  invoices: [],
  products: [],
  routes: [],
  drivers: [],
};
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useAuth: () => ({ user: authUser }),
}));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
jest.mock("@/lib/api/addons", () => ({
  useRoutesAccess: () => ({ enabled: mockRoutesOn, resolved: true }),
  useDeliveryAccess: () => ({ enabled: false, resolved: true }),
}));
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
const q = (data: unknown) => ({ data, isLoading: false, isError: false });
const list = { data: [], meta: { total: 0 } };
jest.mock("@/lib/api/orders", () => ({ useOrders: () => q(list) }));
jest.mock("@/lib/api/finance", () => ({
  useFinanceDashboard: (o: Seen) => {
    mockSeen.finance.push(o);
    return q({ summaryTable: { today: { sales: 0 } }, arAging: { total: "0", current: "0" } });
  },
}));
jest.mock("@/lib/api/invoices", () => ({
  useInvoices: (_p: unknown, o: Seen) => {
    mockSeen.invoices.push(o);
    return q(list);
  },
}));
jest.mock("@/lib/api/routes", () => ({
  useRouteRuns: (_p: unknown, o: Seen) => {
    mockSeen.routes.push(o);
    return q(list);
  },
}));
jest.mock("@/lib/api/drivers", () => ({
  useDrivers: (_p: unknown, o: Seen) => {
    mockSeen.drivers.push(o);
    return q(list);
  },
}));
jest.mock("@/lib/api/products", () => ({
  useProducts: (_p: unknown, o: Seen) => {
    mockSeen.products.push(o);
    return q(list);
  },
}));
jest.mock("@/lib/api-client", () => ({
  ...jest.requireActual("@/lib/api-client"),
  apiClient: { get: jest.fn().mockResolvedValue({ data: {} }) },
}));

const live = (name: string) => mockSeen[name].some((o) => o?.enabled !== false);

beforeEach(() => {
  window.localStorage.clear();
  authUser = { id: "u1", role: "OPERATOR", tenantSlug: "acme" };
  mockRoutesOn = true;
  mockDenied = [];
  for (const k of Object.keys(mockSeen)) mockSeen[k] = [];
});

describe("W-1497 B1 dashboard reads follow the widget that draws them", () => {
  it("an OPERATOR with every group open reads finance, overdue invoices and low stock", () => {
    renderWithProviders(<DashboardPage />);
    expect({
      finance: live("finance"),
      invoices: live("invoices"),
      products: live("products"),
    }).toEqual({ finance: true, invoices: true, products: true });
  });

  it("a CUSTOMER sends no finance-dashboard request", () => {
    authUser = { id: "u2", role: "CUSTOMER", tenantSlug: "acme" };
    renderWithProviders(<DashboardPage />);
    expect(live("finance")).toBe(false);
  });

  it("FINANCE and REPORTS denied: the finance-dashboard read is off", () => {
    mockDenied = ["FINANCE", "REPORTS"];
    renderWithProviders(<DashboardPage />);
    expect(live("finance")).toBe(false);
  });

  it("FINANCE denied: overdue invoices off, AR aging's finance read still on", () => {
    mockDenied = ["FINANCE"];
    renderWithProviders(<DashboardPage />);
    expect({ invoices: live("invoices"), finance: live("finance") }).toEqual({
      invoices: false,
      finance: true,
    });
  });

  it("a DRIVER without routes and a CUSTOMER send no low-stock products request", () => {
    authUser = { id: "u3", role: "DRIVER", tenantSlug: "acme" };
    mockRoutesOn = false;
    const driver = renderWithProviders(<DashboardPage />);
    expect(live("products")).toBe(false);
    driver.unmount();
    mockSeen.products = [];
    authUser = { id: "u2", role: "CUSTOMER", tenantSlug: "acme" };
    renderWithProviders(<DashboardPage />);
    expect(live("products")).toBe(false);
  });

  it("a CUSTOMER still reads its own overdue invoices (its own rule, not the staff tile gate)", () => {
    authUser = { id: "u2", role: "CUSTOMER", tenantSlug: "acme" };
    renderWithProviders(<DashboardPage />);
    expect(live("invoices")).toBe(true);
  });

  it("the low-stock widget's link stays /products?lowStock=true", () => {
    renderWithProviders(<DashboardPage />);
    const link = screen.getByRole("link", { name: /Inventory/ });
    expect(link.getAttribute("href")).toBe("/products?lowStock=true");
  });
});
