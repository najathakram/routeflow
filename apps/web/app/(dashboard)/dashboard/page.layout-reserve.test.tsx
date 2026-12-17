import * as React from "react";
import * as fs from "fs";
import * as path from "path";
import { renderWithProviders, screen } from "@/test-utils/render";
import { lastKnownRoutesKey } from "@/lib/last-known-routes-access";
import DashboardPage from "./page";

/**
 * PKG-8 (dashboard CLS). jsdom has no layout, so "same height" is pinned at the class level:
 * a skeleton and its loaded twin carry the same shared min-h constant. The measured CLS lives in
 * e2e/69-dashboard-cls.spec.ts.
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
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useAuth: () => ({ user: authUser }),
}));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
let routes: { enabled: boolean; resolved: boolean; pending?: boolean } = {
  enabled: true,
  resolved: true,
};
let delivery = false;
jest.mock("@/lib/api/addons", () => ({
  useRoutesAccess: () => routes,
  useDeliveryAccess: () => ({ enabled: delivery, resolved: true }),
}));
// B8: the AR aging link reads the plan's `flag.reports`; the default is a plan WITH Reports.
let reports = { enabled: true, resolved: true, failed: false };
jest.mock("@/lib/api/plan-flags", () => ({ usePlanFlag: () => reports }));
let counterButton = false;
jest.mock("@/lib/api/counter-sale", () => ({
  useCounterSaleGate: () => ({
    deniedGroups: [],
    showButton: counterButton,
    mayUseTill: true,
    permsKnown: true,
    capability: counterButton ? { counter: "optional", methods: ["ROUTE"] } : undefined,
  }),
}));
jest.mock("@/lib/stock-label", () => ({ unitsLabel: () => "" }));
let loading = true;
const q = (data: unknown) => ({
  data: loading ? undefined : data,
  isLoading: loading,
  isError: false,
});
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

const KEY = lastKnownRoutesKey("acme", "u1");
const ALL_LABELS = [
  "Today's revenue",
  "Overdue invoices",
  "Active orders",
  "Scheduled routes",
  "Active drivers",
  "Low stock items",
];
const labelsShown = () => ALL_LABELS.filter((l) => screen.queryAllByText(l).length > 0);
const hrefs = (c: HTMLElement) =>
  Array.from(c.querySelectorAll("a[href]")).map((a) => a.getAttribute("href") as string);

beforeEach(() => {
  loading = true;
  routes = { enabled: true, resolved: true };
  delivery = false;
  reports = { enabled: true, resolved: true, failed: false };
  counterButton = false;
  authUser = { id: "u1", role: "OPERATOR", tenantSlug: "acme" };
  window.localStorage.clear();
});

describe("D1 stat grid skeleton parity", () => {
  it("renders as many stat-skeletons as loaded cards, with the same shared min-h class", () => {
    const a = renderWithProviders(<DashboardPage />);
    const stats = screen.getByTestId("dashboard-stats");
    const sk = screen.getAllByTestId("stat-skeleton");
    const skMinH = sk.map((n) => n.className.match(/min-h-\[[^\]]+\]/)?.[0]);
    a.unmount();
    loading = false;
    const b = renderWithProviders(<DashboardPage />);
    const loadedCards = screen.getByTestId("dashboard-stats").children;
    expect(stats).toBeTruthy();
    expect(sk).toHaveLength(6);
    expect(loadedCards).toHaveLength(sk.length);
    const loadedMinH = Array.from(loadedCards).map(
      (c) => c.firstElementChild?.className.match(/min-h-\[[^\]]+\]/)?.[0],
    );
    expect(new Set([...skMinH, ...loadedMinH]).size).toBe(1);
    expect(skMinH[0]).toBeDefined();
    b.unmount();
  });
});

describe("D2 routes/drivers slot reservation (last-known access)", () => {
  it("known-no-routes tenant: no routes/drivers slot while unresolved", () => {
    window.localStorage.setItem(KEY, "0");
    routes = { enabled: false, resolved: false, pending: true };
    renderWithProviders(<DashboardPage />);
    expect(screen.getAllByTestId("stat-skeleton")).toHaveLength(4);
  });
  it("known-routes tenant: slots reserved while unresolved", () => {
    window.localStorage.setItem(KEY, "1");
    routes = { enabled: false, resolved: false, pending: true };
    renderWithProviders(<DashboardPage />);
    expect(screen.getAllByTestId("stat-skeleton")).toHaveLength(6);
  });
  it("known-routes tenant: the Route Runs and Driver status panels are reserved too", () => {
    window.localStorage.setItem(KEY, "1");
    routes = { enabled: false, resolved: false, pending: true };
    renderWithProviders(<DashboardPage />);
    expect(screen.getByText("Scheduled route runs")).toBeTruthy();
    expect(screen.getByText("Driver status")).toBeTruthy();
  });
  it("known-no-routes / first visit: no Route Runs or Driver status panel while unresolved", () => {
    routes = { enabled: false, resolved: false, pending: true };
    renderWithProviders(<DashboardPage />);
    expect(screen.queryByText("Scheduled route runs")).toBeNull();
    expect(screen.queryByText("Driver status")).toBeNull();
  });
  it("stored ON but the addons read ERRORED: no routes/drivers skeletons and no Route Runs panel", () => {
    window.localStorage.setItem(KEY, "1");
    routes = { enabled: false, resolved: false, pending: false };
    renderWithProviders(<DashboardPage />);
    expect(screen.getAllByTestId("stat-skeleton")).toHaveLength(4);
    expect(screen.queryByText("Scheduled route runs")).toBeNull();
    expect(screen.queryByText("Driver status")).toBeNull();
  });
  it("first visit (nothing stored): not reserved", () => {
    routes = { enabled: false, resolved: false, pending: true };
    renderWithProviders(<DashboardPage />);
    expect(screen.getAllByTestId("stat-skeleton")).toHaveLength(4);
  });
  it("storage blocked (accessor throws): no crash, not reserved", () => {
    const real = Storage.prototype.getItem;
    const get = jest.spyOn(Storage.prototype, "getItem").mockImplementation(function (
      this: Storage,
      k: string,
    ) {
      if (k.startsWith("rf:dash:")) throw new Error("blocked");
      return real.call(this, k);
    });
    try {
      routes = { enabled: false, resolved: false, pending: true };
      renderWithProviders(<DashboardPage />);
      expect(screen.getAllByTestId("stat-skeleton")).toHaveLength(4);
    } finally {
      get.mockRestore();
    }
  });
  it("writes the resolved value, and a resolved-no tenant never gets a slot", () => {
    routes = { enabled: false, resolved: true };
    window.localStorage.setItem(KEY, "1");
    renderWithProviders(<DashboardPage />);
    expect(screen.getAllByTestId("stat-skeleton")).toHaveLength(4);
    expect(window.localStorage.getItem(KEY)).toBe("0");
  });
  it("a reserved slot resolves to the real card when routes turn out enabled", () => {
    loading = false;
    routes = { enabled: true, resolved: true };
    renderWithProviders(<DashboardPage />);
    expect(labelsShown()).toEqual(ALL_LABELS);
    expect(window.localStorage.getItem(KEY)).toBe("1");
  });
});

describe("skeleton and loaded twins share one min-h constant per region", () => {
  const minH = (el: Element | null | undefined) => el?.className.match(/min-h-\[[^\]]+\]/)?.[0];
  it("AR aging, overdue, urgent and low stock", () => {
    const a = renderWithProviders(<DashboardPage />);
    const [ar, overdue, urgent, low] = screen.getAllByTestId("list-skeleton").map((n) => minH(n));
    a.unmount();
    loading = false;
    renderWithProviders(<DashboardPage />);
    const up = (text: string, sel: string) =>
      screen.getByRole("heading", { name: text }).closest(sel);
    expect(ar).toBeDefined();
    expect(minH(up("AR aging", "div.overflow-hidden"))).toBe(ar);
    expect(minH(up("Overdue invoices", "div.overflow-hidden"))).toBe(overdue);
    expect(minH(screen.getByText("All clear").closest("div.flex.items-center"))).toBe(urgent);
    expect(minH(up("Low stock", "div.overflow-hidden"))).toBe(low);
  });
  it("the pipeline skeleton is hidden from assistive tech and not focusable", () => {
    renderWithProviders(<DashboardPage />);
    const p = screen.getByTestId("pipeline-skeleton");
    expect(p.getAttribute("aria-hidden")).toBe("true");
    p.querySelectorAll("a").forEach((l) => expect(l.getAttribute("tabindex")).toBe("-1"));
  });
});

describe("D3 list regions reserve a fixed min-h", () => {
  it("overdue, AR aging, urgent and low-stock skeletons all carry min-h", () => {
    const { container } = renderWithProviders(<DashboardPage />);
    const regions = Array.from(container.querySelectorAll("[data-testid='list-skeleton']"));
    expect(regions.length).toBeGreaterThanOrEqual(4);
    regions.forEach((r) => expect(r.className).toMatch(/min-h-\[/));
    expect(screen.getByTestId("pipeline-skeleton")).toBeTruthy();
  });
});

describe("D5 no feature lost: per-role cards, links and gates (loaded)", () => {
  beforeEach(() => {
    loading = false;
  });
  it("operator with routes: every card, panel and link", () => {
    const { container } = renderWithProviders(<DashboardPage />);
    expect(labelsShown()).toEqual(ALL_LABELS);
    const h = hrefs(container);
    [
      "/invoices/new",
      "/routes/create",
      "/orders?action=new&builder=1",
      "/finance/dashboard",
      "/invoices?status=OVERDUE",
      "/orders",
      "/routes",
      "/drivers",
      "/products?lowStock=true",
      "/finance/reports?report=ar-aging",
      "/orders?status=PENDING",
      "/orders?status=CONFIRMED",
      "/orders?status=OUT_FOR_DELIVERY",
      "/orders?status=DELIVERED",
      "/orders?status=CANCELLED",
    ].forEach((href) => expect(h).toContain(href));
    ["Scheduled route runs", "Driver status", "Recent orders", "Low stock", "AR aging"].forEach(
      (t) => expect(screen.getAllByText(t).length).toBeGreaterThan(0),
    );
    expect(screen.getByTestId("pipeline-strip")).toBeTruthy();
  });
  // CQ-22: "AR aging > Full report" pointed at /finance/reports/ar-aging, a route that does not exist (Next prefetches the
  // visible link on every dashboard load, so it also logged a 404 each time the clerk went on to the counter).
  it("every internal link on the dashboard points at a page that exists", () => {
    const { container } = renderWithProviders(<DashboardPage />);
    const dashboardDir = path.join(__dirname, "..");
    const missing = hrefs(container)
      .filter((h) => h.startsWith("/"))
      .map((h) => h.split(/[?#]/)[0])
      .filter((p) => p !== "/" && !fs.existsSync(path.join(dashboardDir, p, "page.tsx")));
    expect(missing).toEqual([]);
  });
  it("AR aging's Full report opens the finance reports page on the AR aging report", () => {
    const { container } = renderWithProviders(<DashboardPage />);
    const link = Array.from(container.querySelectorAll("a")).find((a) =>
      /Full report/.test(a.textContent ?? ""),
    );
    expect(link?.getAttribute("href")).toBe("/finance/reports?report=ar-aging");
  });
  // B8. Entry condition: loaded, operator, `financeData.arAging` present (the widget renders only then), and the
  // subscription says whether `flag.reports` is granted. Red on master: the link rendered on every plan.
  it("B8 plan without Reports: no Full report link; Finance overview instead", () => {
    reports = { enabled: false, resolved: true, failed: false };
    const { container } = renderWithProviders(<DashboardPage />);
    expect(screen.queryByRole("link", { name: /Full report/ })).toBeNull();
    expect(hrefs(container)).not.toContain("/finance/reports?report=ar-aging");
    const link = screen.getByRole("link", { name: /Finance overview/ });
    expect(link.getAttribute("href")).toBe("/finance/dashboard");
  });
  it("B8 Reports flag still loading: no AR link at all", () => {
    reports = { enabled: true, resolved: false, failed: false };
    const { container } = renderWithProviders(<DashboardPage />);
    expect(screen.queryByRole("link", { name: /Full report/ })).toBeNull();
    expect(screen.queryByRole("link", { name: /Finance overview/ })).toBeNull();
    expect(hrefs(container)).not.toContain("/finance/reports?report=ar-aging");
  });
  it("B8 plan with Reports: Full report unchanged, no Finance overview link", () => {
    const { container } = renderWithProviders(<DashboardPage />);
    expect(hrefs(container)).toContain("/finance/reports?report=ar-aging");
    expect(screen.queryByRole("link", { name: /Finance overview/ })).toBeNull();
  });
  it("New order offers the menu for an operator only when the gate says so (REG-B1: never for a customer)", () => {
    counterButton = true;
    const a = renderWithProviders(<DashboardPage />);
    expect(a.queryByTestId("new-order-open")).not.toBeNull();
    a.unmount();
    authUser = { id: "u1", role: "CUSTOMER", tenantSlug: "acme" };
    const b = renderWithProviders(<DashboardPage />);
    // Owner ruling (B1): New order is hidden for customers, so the customer dashboard has no quick-create.
    expect(b.queryByTestId("new-order-open")).toBeNull();
    b.unmount();
    counterButton = false;
    const c = renderWithProviders(<DashboardPage />);
    expect(c.queryByTestId("new-order-open")).toBeNull();
    expect(hrefs(c.container)).not.toContain("/orders?action=new&builder=1"); // still the customer session (REG-B1)
  });
  it("tenant admin renders the same as operator", () => {
    authUser = { id: "u1", role: "TENANT_ADMIN", tenantSlug: "acme" };
    renderWithProviders(<DashboardPage />);
    expect(labelsShown()).toEqual(ALL_LABELS);
  });
  it("operator without routes: no routes/drivers cards, links or panels", () => {
    routes = { enabled: false, resolved: true };
    const { container } = renderWithProviders(<DashboardPage />);
    expect(labelsShown()).toEqual([
      "Today's revenue",
      "Overdue invoices",
      "Active orders",
      "Low stock items",
    ]);
    const h = hrefs(container);
    expect(h).not.toContain("/routes/create");
    expect(h).not.toContain("/drivers");
    expect(screen.queryByText("Scheduled route runs")).toBeNull();
    expect(screen.queryByText("Driver status")).toBeNull();
  });
  it("customer: quick create, overdue + active orders, recent orders", () => {
    authUser = { id: "u1", role: "CUSTOMER", tenantSlug: "acme" };
    routes = { enabled: false, resolved: true };
    const { container } = renderWithProviders(<DashboardPage />);
    expect(labelsShown()).toEqual(["Overdue invoices", "Active orders"]);
    const h = hrefs(container);
    // Owner ruling (B1): a customer gets no New order link (it was a dead link into the staff builder).
    expect(h).not.toContain("/orders?action=new&builder=1");
    expect(h).toContain("/orders");
    expect(screen.getByText("Recent orders")).toBeTruthy();
  });
  it("driver with routes: redirect (renders nothing)", () => {
    authUser = { id: "u1", role: "DRIVER", tenantSlug: "acme" };
    const { container } = renderWithProviders(<DashboardPage />);
    expect(container.textContent).toBe("");
  });
  it("driver with no add-on: the no-routes card, no business cards", () => {
    authUser = { id: "u1", role: "DRIVER", tenantSlug: "acme" };
    routes = { enabled: false, resolved: true };
    renderWithProviders(<DashboardPage />);
    expect(screen.getByText("No routes to show yet")).toBeTruthy();
    expect(screen.queryByText("Recent orders")).toBeNull();
  });
  it("dual-role operator with routes: the Switch view mode control", () => {
    authUser = { id: "u1", role: "OPERATOR", tenantSlug: "acme", canActAsDriver: true };
    renderWithProviders(<DashboardPage />);
    expect(screen.getByLabelText("Switch view mode")).toBeTruthy();
  });
});
