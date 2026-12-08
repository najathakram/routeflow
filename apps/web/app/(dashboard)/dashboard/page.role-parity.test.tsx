import * as React from "react";
import { renderWithProviders, screen } from "@/test-utils/render";
import DashboardPage from "./page";
import { MODE_STORAGE_KEY } from "./_widgets/ModeSwitcher";

/**
 * W-1497 B1 guard: with nothing saved, every role sees exactly the sections the page had before the sections became
 * widgets, in the same order. A new built-in default (or a gate moved into a widget) that drops one is red here.
 * Harness as page.customer-role.test.tsx.
 */
jest.mock("@/components/PwaInstallPrompt", () => ({ PwaInstallPrompt: () => null }));
jest.mock("next/navigation", () => ({
  ...jest.requireActual("next/navigation"),
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), prefetch: jest.fn() }),
  usePathname: () => "/dashboard",
}));
let authUser: { id: string; role: string; tenantSlug: string; canActAsDriver?: boolean } = {
  id: "u1",
  role: "OPERATOR",
  tenantSlug: "acme",
};
let mockRoutesOn = true;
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
    deniedGroups: [],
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
  useFinanceDashboard: () =>
    q({ summaryTable: { today: { sales: 0 } }, arAging: { total: "0", current: "0" } }),
}));
jest.mock("@/lib/api/invoices", () => ({ useInvoices: () => q(list) }));
jest.mock("@/lib/api/routes", () => ({ useRouteRuns: () => q(list) }));
jest.mock("@/lib/api/drivers", () => ({ useDrivers: () => q(list) }));
jest.mock("@/lib/api/products", () => ({ useProducts: () => q(list) }));
jest.mock("@/lib/api-client", () => ({
  ...jest.requireActual("@/lib/api-client"),
  apiClient: { get: jest.fn().mockResolvedValue({ data: {} }) },
}));

/** Each section is located by markup the page already had; the order is the DOM order. */
const MARKERS: Array<[string, () => HTMLElement | null]> = [
  ["stat-cards", () => screen.queryByTestId("dashboard-stats")],
  ["pipeline", () => screen.queryByTestId("pipeline-strip")],
  ["ar-aging", () => screen.queryByRole("heading", { name: "AR aging" })],
  ["overdue-invoices", () => screen.queryByRole("heading", { name: "Overdue invoices" })],
  ["urgent-orders", () => screen.queryByText("No urgent orders at this time.")],
  ["route-runs", () => screen.queryByRole("heading", { name: "Scheduled route runs" })],
  ["driver-status", () => screen.queryByText("Driver status")],
  ["low-stock", () => screen.queryByRole("heading", { name: "Low stock" })],
  ["recent-orders", () => screen.queryByRole("heading", { name: "Recent orders" })],
];

function sectionsInDomOrder(): string[] {
  const found = MARKERS.flatMap(([id, find]) => {
    const el = find();
    return el ? [{ id, el }] : [];
  });
  found.sort((a, b) =>
    a.el.compareDocumentPosition(b.el) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1,
  );
  return found.map((f) => f.id);
}

const STAFF_ORDER = [
  "stat-cards",
  "pipeline",
  "ar-aging",
  "overdue-invoices",
  "urgent-orders",
  "route-runs",
  "driver-status",
  "low-stock",
  "recent-orders",
];

beforeEach(() => {
  window.localStorage.clear();
  authUser = { id: "u1", role: "OPERATOR", tenantSlug: "acme" };
  mockRoutesOn = true;
});

describe("W-1497 B1 each role with nothing saved shows exactly today's sections, in today's order", () => {
  it.each(["OPERATOR", "TENANT_ADMIN"])("%s sees every section in page order", (role) => {
    authUser = { id: "u1", role, tenantSlug: "acme" };
    renderWithProviders(<DashboardPage />);
    expect(sectionsInDomOrder()).toEqual(STAFF_ORDER);
  });

  it("an OPERATOR on a tenant without routes loses only the route and driver cards", () => {
    mockRoutesOn = false;
    renderWithProviders(<DashboardPage />);
    expect(sectionsInDomOrder()).toEqual(
      STAFF_ORDER.filter((id) => id !== "route-runs" && id !== "driver-status"),
    );
  });

  it("a dual-role OPERATOR in driver mode sees the key figures, route runs and Recent orders (C15)", () => {
    authUser = { id: "u4", role: "OPERATOR", tenantSlug: "acme", canActAsDriver: true };
    window.localStorage.setItem(MODE_STORAGE_KEY, "driver");
    renderWithProviders(<DashboardPage />);
    expect(sectionsInDomOrder()).toEqual(["stat-cards", "route-runs", "recent-orders"]);
  });

  it("a CUSTOMER sees the key figures and Recent orders", () => {
    authUser = { id: "u2", role: "CUSTOMER", tenantSlug: "acme" };
    renderWithProviders(<DashboardPage />);
    expect(sectionsInDomOrder()).toEqual(["stat-cards", "recent-orders"]);
  });

  it("a DRIVER with no routes add-on sees the key figures only", () => {
    authUser = { id: "u3", role: "DRIVER", tenantSlug: "acme" };
    mockRoutesOn = false;
    renderWithProviders(<DashboardPage />);
    expect(sectionsInDomOrder()).toEqual(["stat-cards"]);
  });
});
