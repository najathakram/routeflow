import * as React from "react";
import { renderWithProviders, screen, waitFor, within } from "@/test-utils/render";
import { apiClient } from "@/lib/api-client";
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
let mockGate: Record<string, unknown> = {};
const knownGate = (deniedGroups: string[]) => ({
  deniedGroups,
  showButton: false,
  mayUseTill: true,
  permsKnown: true,
  permsFailed: false,
  capability: undefined,
});
mockGate = knownGate([]);
jest.mock("@/lib/api/counter-sale", () => ({
  useCounterSaleGate: () => mockGate,
}));
jest.mock("@/lib/stock-label", () => ({ unitsLabel: () => "" }));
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
jest.mock("@/lib/api/ops-dashboard", () => ({
  useOpsFigure: () => ({ data: undefined, isLoading: false, isError: true }),
}));
jest.mock("@/lib/api-client", () => ({
  ...jest.requireActual("@/lib/api-client"),
  apiClient: { get: jest.fn().mockResolvedValue({ data: {} }) },
}));

const FIND: Record<string, () => HTMLElement> = {
  "stat-cards": () => screen.getByTestId("dashboard-stats"),
  pipeline: () => screen.getByTestId("pipeline-strip"),
  "ar-aging": () => screen.getByRole("heading", { name: "AR aging" }),
  "overdue-invoices": () => screen.getByRole("heading", { name: "Overdue invoices" }),
  "urgent-orders": () => screen.getByText("No urgent orders at this time."),
  "route-runs": () => screen.getByRole("heading", { name: "Active route runs" }),
  "driver-status": () => screen.getByText("Driver status"),
  "low-stock": () => screen.getByRole("heading", { name: "Low stock" }),
  "ops-figures": () => screen.getByTestId("dashboard-ops"),
  "recent-orders": () => screen.getByRole("heading", { name: "Recent orders" }),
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
      expect(shown).toEqual(["stat-cards", "recent-orders"]);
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
    expect(byId("low-stock").mayUse(denying("FINANCE"))).toBe(true);
    expect(byId("overdue-invoices").mayUse(denying("CATALOG"))).toBe(true);
    // /finance/dashboard is FINANCE or REPORTS: one still open keeps the tile.
    expect(byId("ar-aging").mayUse(denying("FINANCE"))).toBe(true);
    expect(byId("ar-aging").mayUse(denying("FINANCE", "REPORTS"))).toBe(false);
  });

  it("low stock reads ProductsController.findAll (BASE): a CATALOG-denied operator still sees it", () => {
    expect(byId("low-stock").mayUse(denying("CATALOG"))).toBe(true);
    expect(byId("low-stock").mayUse(denying("CATALOG", "FINANCE", "REPORTS"))).toBe(true);
  });

  it("a super admin sees every widget", () => {
    const sa: SurfacePrincipal = { role: "SUPER_ADMIN", deniedGroups: [] };
    for (const w of DASHBOARD_WIDGETS) expect(w.mayUse(sa)).toBe(true);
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
      <DashboardWidgetSlot
        id="overdue-invoices"
        ctx={{} as never}
        principal={denying("FINANCE")}
      />,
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

describe("gated tiles on the page as an OPERATOR (W-1497 PR2 fix)", () => {
  afterEach(() => {
    mockGate = knownGate([]);
  });
  const rows = () =>
    document.querySelectorAll('div[class~="gap-6"][class~="lg:grid-cols-2"]').length;

  it("while the groups load, each gated slot reserves its space with its skeleton", () => {
    mockGate = { ...knownGate([]), permsKnown: false };
    renderWithProviders(<DashboardPage />);
    expect(screen.getAllByTestId("list-skeleton").length).toBeGreaterThanOrEqual(3);
    expect(screen.queryByTestId("tile-access-unknown")).toBeNull();
  });

  it("when the groups read fails, each gated slot says so in one line, never nothing", () => {
    mockGate = { ...knownGate([]), permsKnown: false, permsFailed: true };
    renderWithProviders(<DashboardPage />);
    // The three W-1497 PR2 tiles, the five order, dispatch and driver tiles (B1) and Operations (W-1980).
    expect(screen.getAllByTestId("tile-access-unknown")).toHaveLength(9);
    expect(screen.getByText(/Couldn.t load AR aging/)).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "AR aging" })).toBeNull();
  });

  it("FINANCE denied: the Overdue panel and its key figure go together; AR aging stays", () => {
    mockGate = knownGate(["FINANCE"]);
    renderWithProviders(<DashboardPage />);
    expect(screen.queryByRole("heading", { name: "Overdue invoices" })).toBeNull();
    expect(screen.queryByText("Overdue invoices")).toBeNull();
    expect(screen.getByRole("heading", { name: "AR aging" })).toBeTruthy();
    expect(screen.getByText("Today's revenue")).toBeTruthy();
  });

  it("FINANCE and REPORTS denied: AR aging and Today's revenue go, and the finance row leaves no gap", () => {
    renderWithProviders(<DashboardPage />);
    const withRow = rows();
    document.body.innerHTML = "";
    mockGate = knownGate(["FINANCE", "REPORTS"]);
    renderWithProviders(<DashboardPage />);
    expect(screen.queryByRole("heading", { name: "AR aging" })).toBeNull();
    expect(screen.queryByText("Today's revenue")).toBeNull();
    expect(rows()).toBe(withRow - 1);
  });

  it("CATALOG denied: low stock is BASE, so its panel and figure stay", () => {
    mockGate = knownGate(["CATALOG"]);
    renderWithProviders(<DashboardPage />);
    expect(screen.getByRole("heading", { name: "Low stock" })).toBeTruthy();
    expect(screen.getByText("Low stock items")).toBeTruthy();
  });
});

describe("order and dispatch tiles on the page as an OPERATOR (W-1497 B1)", () => {
  afterEach(() => {
    mockGate = knownGate([]);
  });

  it("ORDERS denied: pipeline, urgent orders and recent orders render nothing", () => {
    mockGate = knownGate(["ORDERS"]);
    renderWithProviders(<DashboardPage />);
    expect(screen.queryByTestId("pipeline-strip")).toBeNull();
    expect(screen.queryByText("No urgent orders at this time.")).toBeNull();
    expect(screen.queryByRole("heading", { name: "Recent orders" })).toBeNull();
  });

  it("ORDERS denied: no /orders query is enabled and no New order control renders", () => {
    mockUseOrders.mockClear();
    mockGate = knownGate(["ORDERS"]);
    renderWithProviders(<DashboardPage />);
    const enabledReads = mockUseOrders.mock.calls.filter(
      (c) => (c[1] as { enabled?: boolean } | undefined)?.enabled === true,
    );
    expect(enabledReads).toHaveLength(0);
    expect(screen.queryByText("Active orders")).toBeNull();
    expect(screen.queryByText("New order")).toBeNull();
  });

  it("ORDERS allowed: the /orders reads are enabled and New order renders", () => {
    mockUseOrders.mockClear();
    mockGate = knownGate([]);
    renderWithProviders(<DashboardPage />);
    const enabledReads = mockUseOrders.mock.calls.filter(
      (c) => (c[1] as { enabled?: boolean } | undefined)?.enabled === true,
    );
    expect(enabledReads.length).toBeGreaterThan(0);
    expect(screen.getByText("Active orders")).toBeTruthy();
    expect(screen.getByText("New order")).toBeTruthy();
  });

  it("the revenue figure never wraps mid-number", () => {
    mockGate = knownGate([]);
    renderWithProviders(<DashboardPage />);
    const value = within(screen.getByTestId("dashboard-stats")).getByText("$0.00");
    expect(value.className).toMatch(/whitespace-nowrap/);
    expect(value.className).toMatch(/tabular-nums/);
  });

  it("the revenue figure is not in the same row as the card's icon (it has the card's full width)", () => {
    mockGate = knownGate([]);
    renderWithProviders(<DashboardPage />);
    const value = within(screen.getByTestId("dashboard-stats")).getByText("$0.00");
    const card = value.closest("a")!.firstElementChild!;
    const icon = card.querySelector("svg")!;
    // The lowest ancestor holding both the figure and the icon is the card itself, never a flex row of the two.
    let common: HTMLElement | null = icon.parentElement;
    while (common && !common.contains(value)) common = common.parentElement;
    expect(common).toBe(card);
  });

  it("the stacked revenue figure and its ancestors up to the card carry no negative margin", () => {
    mockGate = knownGate([]);
    renderWithProviders(<DashboardPage />);
    const value = within(screen.getByTestId("dashboard-stats")).getByText("$0.00");
    const card = value.closest("a")!.firstElementChild!;
    const negative: string[] = [];
    for (
      let el: HTMLElement | null = value;
      el && el !== card.parentElement;
      el = el.parentElement
    ) {
      negative.push(...el.className.split(/\s+/).filter((c) => /(^|:)-m[tbylrxs]?-/.test(c)));
    }
    expect(negative).toEqual([]);
  });

  it("a full operator on the phone grid: six one-column cards, no card spans two columns", () => {
    mockGate = knownGate([]);
    renderWithProviders(<DashboardPage />);
    const grid = screen.getByTestId("dashboard-stats");
    const cards = Array.from(grid.children);
    expect(cards).toHaveLength(6);
    cards.forEach((c) => expect(c.className).not.toMatch(/(^|\s)col-span-2(\s|$)/));
    expect(grid.className).toMatch(/(^|\s)grid-cols-2(\s|$)/);
  });

  it("permissions still loading: Active orders is a skeleton, not a dash", () => {
    mockGate = { ...knownGate([]), permsKnown: false, permsFailed: false };
    renderWithProviders(<DashboardPage />);
    const grid = screen.getByTestId("dashboard-stats");
    expect(within(grid).queryByText("Active orders")).toBeNull();
    expect(within(grid).queryAllByTestId("stat-skeleton").length).toBeGreaterThan(0);
  });

  it("DISPATCH denied: route runs hidden, driver status (BASE) stays", () => {
    mockGate = knownGate(["DISPATCH"]);
    renderWithProviders(<DashboardPage />);
    expect(screen.queryByRole("heading", { name: "Active route runs" })).toBeNull();
    expect(screen.getByText("Driver status")).toBeTruthy();
  });
});

describe("W-2923: the dashboard of an Invoices only business", () => {
  const ORDER_WIDGETS = [
    "pipeline",
    "urgent-orders",
    "route-runs",
    "driver-status",
    "recent-orders",
  ];
  const ORDER_TEXTS = [
    "Active orders",
    "Active routes",
    "Active drivers",
    "Route orders in full",
    "Due out today",
    "New route",
    "New order",
  ];
  const shown = () =>
    Object.keys(FIND).filter((id) => {
      try {
        return !!FIND[id]();
      } catch {
        return false;
      }
    });
  const open = async (invoiceStartMode: string) => {
    (apiClient.get as jest.Mock).mockResolvedValue({
      data: { businessName: "Acme Foods", invoiceStartMode },
    });
    renderWithProviders(<DashboardPage />);
    await screen.findByText(/happening at Acme Foods/);
  };
  beforeEach(() => {
    localStorage.clear();
    authUser = { id: "u1", role: "OPERATOR", tenantSlug: "acme", canActAsDriver: true };
  });
  afterEach(() => (apiClient.get as jest.Mock).mockResolvedValue({ data: {} }));

  it("shows no order, route or driver card and no button that starts one", async () => {
    await open("invoices_only");
    await waitFor(() => expect(screen.queryByText("Active orders")).toBeNull());
    expect(shown()).toEqual(Object.keys(FIND).filter((id) => !ORDER_WIDGETS.includes(id)));
    for (const text of ORDER_TEXTS) expect(screen.queryByText(text)).toBeNull();
    expect(screen.getByText("New invoice")).toBeInTheDocument();
    expect(screen.getByText("Open purchase orders")).toBeInTheDocument();
  });

  it.each(["chooser", "sale"])("%s keeps every card and button (guard)", async (mode) => {
    await open(mode);
    expect(shown()).toEqual(Object.keys(FIND));
    for (const text of ORDER_TEXTS) expect(screen.getByText(text)).toBeInTheDocument();
  });

  it("a person in driver mode keeps their own routes", async () => {
    localStorage.setItem("rf-dashboard-view-mode", "driver");
    (apiClient.get as jest.Mock).mockResolvedValue({ data: { invoiceStartMode: "invoices_only" } });
    renderWithProviders(<DashboardPage />);
    await waitFor(() => expect(screen.queryByText("New invoice")).toBeNull());
    expect(shown()).toContain("route-runs");
  });
});
