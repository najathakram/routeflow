import * as React from "react";
import * as fs from "fs";
import * as path from "path";
import { renderWithProviders, screen, waitFor } from "@/test-utils/render";
import DashboardPage from "./page";

jest.mock("@/components/PwaInstallPrompt", () => ({ PwaInstallPrompt: () => null }));
jest.mock("next/navigation", () => ({
  ...jest.requireActual("next/navigation"),
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), prefetch: jest.fn() }),
  usePathname: () => "/dashboard",
}));

let authUser: { role: string } = { role: "DRIVER" };
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useAuth: () => ({ user: authUser }),
}));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));

let access = { routes: false, delivery: false };
jest.mock("@/lib/api/addons", () => ({
  useRoutesAccess: () => ({ enabled: access.routes, resolved: true }),
  useDeliveryAccess: () => ({ enabled: access.delivery, resolved: true }),
}));

jest.mock("@/lib/stock-label", () => ({ unitsLabel: () => "" }));
const idle = { data: undefined, isLoading: false, isError: false };
/** Every options object the dashboard passed to an operator/customer-only read. */
const reads: {
  hook: string;
  params?: { fulfillPath?: string; limit?: number; page?: number; status?: string };
  options: { enabled?: boolean } | undefined;
}[] = [];
/** Served `GET /tenants/me/features` body: undefined = an unset account (today's behaviour). */
let features: unknown = undefined;
jest.mock("@/lib/tenant-features", () => ({
  useTenantFeatures: () => ({ data: features }),
}));
const SHIPPING_CAPS = {
  capabilities: {
    fulfilment: {
      methods: ["SHIP"],
      staffDefault: "SHIP",
      portalMethods: [],
      portalDefault: null,
      counter: "off",
      fleet: false,
    },
  },
};
const isShipTile = (r: (typeof reads)[number]) =>
  r.hook === "useOrders" && r.params?.fulfillPath === "SHIP";
jest.mock("@/lib/api/orders", () => ({
  useOrders: (params: { fulfillPath?: string }, options?: { enabled?: boolean }) => {
    reads.push({ hook: "useOrders", params, options });
    return idle;
  },
}));
jest.mock("@/lib/api/finance", () => ({
  useFinanceDashboard: (options?: { enabled?: boolean }) => {
    reads.push({ hook: "useFinanceDashboard", options });
    return idle;
  },
}));
jest.mock("@/lib/api/invoices", () => ({
  useInvoices: (_p: unknown, options?: { enabled?: boolean }) => {
    reads.push({ hook: "useInvoices", options });
    return idle;
  },
}));
jest.mock("@/lib/api/routes", () => ({
  useRouteRuns: (params: { status?: string }, options?: { enabled?: boolean }) => {
    reads.push({ hook: "useRouteRuns", params, options });
    return idle;
  },
}));
jest.mock("@/lib/api/drivers", () => ({
  useDrivers: (params: { limit?: number }, options?: { enabled?: boolean }) => {
    reads.push({ hook: "useDrivers", params, options });
    return idle;
  },
}));
// A staff member whose groups are known: every gated tile is allowed, so its own read is on.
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
jest.mock("@/lib/api/products", () => ({ useProducts: () => idle }));
jest.mock("@/lib/api-client", () => ({
  ...jest.requireActual("@/lib/api-client"),
  apiClient: { get: jest.fn().mockResolvedValue({ data: { timezone: "America/New_York" } }) },
}));

/**
 * #2254 — a DRIVER (no routes add-on) on /dashboard fired six 403s: /orders ×3
 * (OPERATOR+CUSTOMER only), /invoices and /bookkeeping/finance-dashboard (OPERATOR
 * only), plus the layout's /authorizations/expiring-soon (OPERATOR only), and
 * rendered "Could not load recent orders."
 */
describe("DashboardPage — #2254 a DRIVER fires no operator-only reads", () => {
  beforeEach(() => {
    reads.length = 0;
    features = undefined;
    authUser = { role: "DRIVER" };
    access = { routes: false, delivery: false };
  });

  it("disables every orders/invoices/finance read for a DRIVER", () => {
    renderWithProviders(<DashboardPage />);
    expect(reads.length).toBeGreaterThan(0);
    for (const r of reads)
      expect({ hook: r.hook, enabled: r.options?.enabled }).toEqual({
        hook: r.hook,
        enabled: false,
      });
  });

  it("shows no Recent orders card, and tells a driver with no add-on why", () => {
    renderWithProviders(<DashboardPage />);
    expect(screen.queryByText("Recent orders")).not.toBeInTheDocument();
    expect(screen.getByText(/plan doesn't include routes or deliveries/i)).toBeInTheDocument();
  });

  it("an OPERATOR's reads stay enabled and the Recent orders card still renders", () => {
    authUser = { role: "OPERATOR" };
    renderWithProviders(<DashboardPage />);
    // Unset account: no SHIP-filtered shipping-tile read is made at all.
    // The overdue panel now reads the tenant zone, so the page may render twice: count each read once.
    const once = (rs: typeof reads) => [
      ...new Map(rs.map((r) => [JSON.stringify([r.hook, r.params]), r])).values(),
    ];
    const disabled = once(reads.filter((r) => r.options?.enabled === false));
    // W-1497 B1: the shipping cards own their reads and mount only for a shipping account, so an unset one sends none.
    expect(disabled.some(isShipTile)).toBe(false);
    expect(once(reads.filter(isShipTile)).length).toBe(0);
    expect(screen.getByText("Recent orders")).toBeInTheDocument();
    expect(
      screen.queryByText(/plan doesn't include routes or deliveries/i),
    ).not.toBeInTheDocument();
  });

  it("an OPERATOR's Recent orders, Route runs and Driver status reads are each enabled (W-1497 B1)", () => {
    authUser = { role: "OPERATOR" };
    access = { routes: true, delivery: false };
    renderWithProviders(<DashboardPage />);
    const enabledFor = (
      hook: string,
      match: (p: NonNullable<(typeof reads)[number]["params"]>) => boolean,
    ) =>
      reads
        .filter((r) => r.hook === hook && r.params && match(r.params))
        .map((r) => r.options?.enabled);
    // The key figures also read the active (SCHEDULED or IN_PROGRESS) runs, so a disabled widget read shows as a false entry, not as a missing one.
    const runs = enabledFor(
      "useRouteRuns",
      (p) => (p as { activeOnly?: boolean }).activeOnly === true,
    );
    const drivers = enabledFor("useDrivers", (p) => p.limit === 20);
    const recent = enabledFor("useOrders", (p) => p.page === 1 && p.limit === 5 && !p.status);
    expect({
      recent: recent.length > 0 && recent.every((e) => e !== false),
      runsEverySent: runs.length >= 2 && runs.every((e) => e !== false),
      drivers: drivers.length > 0 && drivers.every((e) => e !== false),
    }).toEqual({ recent: true, runsEverySent: true, drivers: true });
  });

  it("a shipping account's OPERATOR enables both tile reads; a DRIVER sends none", async () => {
    features = SHIPPING_CAPS;
    authUser = { role: "OPERATOR" };
    renderWithProviders(<DashboardPage />);
    // The week tile also waits for the business timezone (/settings), so it enables a render later.
    await waitFor(() => {
      const last = reads.slice(-reads.filter((r) => r.hook === "useOrders").length);
      expect(last.length).toBeGreaterThan(0);
    });
    await waitFor(() => {
      const week = reads.filter(isShipTile).slice(-3);
      expect(week.every((r) => r.options?.enabled !== false)).toBe(true);
    });
    expect(reads.filter(isShipTile).length).toBeGreaterThanOrEqual(3);

    reads.length = 0;
    authUser = { role: "DRIVER" };
    renderWithProviders(<DashboardPage />);
    expect(reads.filter(isShipTile).length).toBe(0);
    for (const r of reads) expect(r.options?.enabled).toBe(false);
  });
});

describe("dashboard layout — #2254 expiring authorizations are read by staff only", () => {
  it("gates useExpiringAuthorizations on the staff role", () => {
    const src = fs.readFileSync(path.join(__dirname, "..", "layout.tsx"), "utf8");
    expect(src).toMatch(/useExpiringAuthorizations\(\{\s*enabled:\s*isStaffRole\s*\}\)/);
  });
});
