import * as React from "react";
import { renderWithProviders, screen } from "@/test-utils/render";
import DashboardPage from "../page";
import type { SurfacePrincipal } from "@routeflow/types";
import { DASHBOARD_WIDGETS, DashboardWidgetSlot } from "./registry";

/**
 * W-1497 PR1: the widget table lists every widget the dashboard renders, in the order it renders
 * them. Each id is located by markup the page already had (no new test ids).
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
  canActAsDriver: true,
};
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useAuth: () => ({ user: authUser }),
}));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
jest.mock("@/lib/api/addons", () => ({
  useRoutesAccess: () => ({ enabled: true, resolved: true }),
  useDeliveryAccess: () => ({ enabled: false, resolved: true }),
}));
jest.mock("@/lib/api/plan-flags", () => ({
  usePlanFlag: () => ({ enabled: true, resolved: true, failed: false }),
}));
jest.mock("@/lib/api/counter-sale", () => ({
  useCounterSaleGate: () => ({
    deniedGroups: [],
    showButton: false,
    mayUseTill: true,
    permsKnown: true,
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

const FIND: Record<string, () => HTMLElement> = {
  "stat-cards": () => screen.getByTestId("dashboard-stats"),
  "ar-aging": () => screen.getByRole("heading", { name: "AR aging" }),
  "overdue-invoices": () => screen.getByRole("heading", { name: "Overdue invoices" }),
  "low-stock": () => screen.getByRole("heading", { name: "Low stock" }),
};

const principal: SurfacePrincipal = { role: "OPERATOR", deniedGroups: [] };

describe("dashboard widget table", () => {
  it("lists every widget the page renders, in the page's DOM order", () => {
    renderWithProviders(<DashboardPage />);
    const ids = DASHBOARD_WIDGETS.map((w) => w.id);
    expect(ids).toEqual(Object.keys(FIND));
    const nodes = ids.map((id) => FIND[id]());
    for (let i = 1; i < nodes.length; i += 1) {
      const follows =
        nodes[i - 1].compareDocumentPosition(nodes[i]) & Node.DOCUMENT_POSITION_FOLLOWING;
      expect(follows).toBeTruthy();
    }
  });

  it("the mode switcher is page chrome: still rendered, not in the table", () => {
    renderWithProviders(<DashboardPage />);
    expect(DASHBOARD_WIDGETS.map((w) => w.id)).not.toContain("mode-switcher");
    expect(screen.getByRole("tablist", { name: "Switch view mode" })).toBeTruthy();
  });

  it("a customer view renders only the widgets the page gates in, in table order", () => {
    authUser = { id: "u2", role: "CUSTOMER", tenantSlug: "acme" };
    try {
      renderWithProviders(<DashboardPage />);
      const shown = DASHBOARD_WIDGETS.filter((w) => {
        try {
          FIND[w.id]();
          return true;
        } catch {
          return false;
        }
      }).map((w) => w.id);
      expect(shown).toEqual(["stat-cards"]);
    } finally {
      authUser = { id: "u1", role: "OPERATOR", tenantSlug: "acme", canActAsDriver: true };
    }
  });

  it("every entry has a title, a component and a gate that allows a staff principal with no denied group", () => {
    for (const w of DASHBOARD_WIDGETS) {
      expect(w.title.length).toBeGreaterThan(0);
      expect(typeof w.component).toBe("function");
      expect(w.mayUse(principal)).toBe(true);
    }
  });
});

describe("dashboard widget mayUse (W-1497 PR2)", () => {
  const byId = (id: string) => DASHBOARD_WIDGETS.find((w) => w.id === id)!;
  const denying = (...g: string[]): SurfacePrincipal => ({ role: "OPERATOR", deniedGroups: g });

  it("follows the page's own group: FINANCE hides overdue invoices, CATALOG hides low stock", () => {
    expect(byId("overdue-invoices").mayUse(denying("FINANCE"))).toBe(false);
    expect(byId("low-stock").mayUse(denying("CATALOG"))).toBe(false);
    expect(byId("low-stock").mayUse(denying("FINANCE"))).toBe(true);
    expect(byId("overdue-invoices").mayUse(denying("CATALOG"))).toBe(true);
    // /finance/dashboard is FINANCE or REPORTS: one still open keeps the tile.
    expect(byId("ar-aging").mayUse(denying("FINANCE"))).toBe(true);
    expect(byId("ar-aging").mayUse(denying("FINANCE", "REPORTS"))).toBe(false);
  });

  it("a tenant admin sees every widget whatever the denied list says", () => {
    const admin: SurfacePrincipal = { role: "TENANT_ADMIN", deniedGroups: ["FINANCE", "CATALOG"] };
    for (const w of DASHBOARD_WIDGETS) expect(w.mayUse(admin)).toBe(true);
  });

  it("loading denied groups hides the gated tiles, never the key figures", () => {
    const loading: SurfacePrincipal = { role: "OPERATOR", deniedGroups: undefined };
    expect(byId("ar-aging").mayUse(loading)).toBe(false);
    expect(byId("stat-cards").mayUse(loading)).toBe(true);
    expect(byId("stat-cards").mayUse({ role: "CUSTOMER", deniedGroups: undefined })).toBe(true);
  });

  it("the slot hides a denied tile and shows an allowed one", () => {
    const denied = renderWithProviders(
      <DashboardWidgetSlot id="low-stock" ctx={{} as never} principal={denying("CATALOG")} />,
    );
    expect(denied.container.textContent).toBe("");
    denied.unmount();
    renderWithProviders(
      <DashboardWidgetSlot
        id="low-stock"
        ctx={
          {
            lowStockLoading: false,
            lowStockTotal: 0,
            lowStockProducts: [],
            lowStockFailed: false,
          } as never
        }
        principal={denying("FINANCE")}
      />,
    );
    expect(screen.getByRole("heading", { name: "Low stock" })).toBeTruthy();
  });
});

describe("DashboardWidgetSlot", () => {
  const ctx = {} as never;

  it("asks the widget's mayUse with the surface principal", () => {
    const spy = jest.spyOn(DASHBOARD_WIDGETS[0], "mayUse").mockReturnValue(false);
    try {
      renderWithProviders(<DashboardWidgetSlot id="stat-cards" ctx={ctx} principal={principal} />);
      expect(spy).toHaveBeenCalledWith(principal);
    } finally {
      spy.mockRestore();
    }
  });

  it("renders nothing when mayUse is false", () => {
    const spy = jest.spyOn(DASHBOARD_WIDGETS[0], "mayUse").mockReturnValue(false);
    try {
      const { container } = renderWithProviders(
        <DashboardWidgetSlot id="stat-cards" ctx={ctx} principal={principal} />,
      );
      expect(container.querySelector("[data-testid]")).toBeNull();
      expect(container.textContent).toBe("");
    } finally {
      spy.mockRestore();
    }
  });

  it("ignores an unknown id", () => {
    const { container } = renderWithProviders(
      <DashboardWidgetSlot id="nope" ctx={ctx} principal={principal} />,
    );
    expect(container.textContent).toBe("");
  });
});
