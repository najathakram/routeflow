import * as React from "react";
import { renderWithProviders, screen } from "@/test-utils/render";
import DashboardPage from "../page";
import { DASHBOARD_WIDGETS } from "./registry";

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
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useAuth: () => ({
    user: { id: "u1", role: "OPERATOR", tenantSlug: "acme", canActAsDriver: true },
  }),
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
  "mode-switcher": () => screen.getByRole("tablist", { name: "Switch view mode" }),
  "stat-cards": () => screen.getByTestId("dashboard-stats"),
  "ar-aging": () => screen.getByRole("heading", { name: "AR aging" }),
  "overdue-invoices": () => screen.getByRole("heading", { name: "Overdue invoices" }),
  "low-stock": () => screen.getByRole("heading", { name: "Low stock" }),
};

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

  it("every entry has a title, a component and a permissive placeholder gate", () => {
    for (const w of DASHBOARD_WIDGETS) {
      expect(w.title.length).toBeGreaterThan(0);
      expect(typeof w.component).toBe("function");
      expect(w.mayUse({} as never)).toBe(true);
    }
  });
});
