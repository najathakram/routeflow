import * as React from "react";
import { act } from "@testing-library/react";
import { renderWithProviders, screen } from "@/test-utils/render";
import DashboardPage from "./page";

/**
 * W-1497 B2 (A18): the greeting and the route-run start times follow the BUSINESS's zone, never the browser's.
 * Only Date is faked (timers stay real, so queries settle). The browser's local hour is pinned to UTC so the test does
 * not depend on the machine's zone.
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
    user: { id: "u1", role: "TENANT_ADMIN", tenantSlug: "acme", tenantId: "t-acme" },
  }),
}));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
jest.mock("@/lib/tenant-features", () => ({
  useTenantFeatures: () => ({ isLoading: false, data: { capabilities: {} } }),
}));
jest.mock("@/lib/api/addons", () => ({
  useRoutesAccess: () => ({ enabled: true, resolved: true }),
  useDeliveryAccess: () => ({ enabled: false, resolved: true }),
}));
jest.mock("@/lib/stock-label", () => ({ unitsLabel: () => "" }));

let zone = "America/Chicago";
const mockGet = jest.fn();
jest.mock("@/lib/api-client", () => ({
  ...jest.requireActual("@/lib/api-client"),
  apiClient: { get: (...a: unknown[]) => mockGet(...a) },
}));
const q = () => ({ data: { data: [], meta: { total: 0 } }, isLoading: false, isError: false });
const run = {
  id: "r1",
  status: "SCHEDULED",
  startedAt: "2026-12-08T16:00:00.000Z",
  route: { name: "Acme North" },
  driver: { contactName: "Sam" },
  stops: [],
  _count: { stops: 0 },
};
jest.mock("@/lib/api/orders", () => ({ useOrders: () => q() }));
jest.mock("@/lib/api/finance", () => ({
  useFinanceDashboard: () => ({
    data: { summaryTable: { today: { sales: 0 } }, arAging: null },
    isLoading: false,
    isError: false,
  }),
}));
jest.mock("@/lib/api/invoices", () => ({ useInvoices: () => q() }));
jest.mock("@/lib/api/routes", () => ({
  useRouteRuns: () => ({
    data: { data: [run], meta: { total: 1 } },
    isLoading: false,
    isError: false,
  }),
}));
jest.mock("@/lib/api/drivers", () => ({ useDrivers: () => q() }));
jest.mock("@/lib/api/products", () => ({ useProducts: () => q() }));

beforeEach(() => {
  window.localStorage.clear();
  zone = "America/Chicago";
  jest.useFakeTimers({
    now: new Date("2026-12-08T16:00:00Z"),
    doNotFake: [
      "setTimeout",
      "setInterval",
      "setImmediate",
      "nextTick",
      "queueMicrotask",
      "clearTimeout",
      "clearInterval",
      "clearImmediate",
    ],
  });
  // the browser's clock reads UTC: 16:00 is "afternoon" there, 10:00 in Chicago
  jest.spyOn(Date.prototype, "getHours").mockImplementation(function (this: Date) {
    return this.getUTCHours();
  });
  mockGet.mockReset();
  mockGet.mockImplementation((url: string) =>
    Promise.resolve({
      data:
        url === "/settings"
          ? { businessName: "Acme Foods", ownerName: "Jane", timezone: zone }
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
afterEach(() => {
  jest.restoreAllMocks();
  jest.useRealTimers();
});

describe("Dashboard: the business's zone, not the browser's", () => {
  it("tenant America/Chicago at 2026-12-08T16:00Z says Good morning", async () => {
    renderWithProviders(<DashboardPage />);
    expect(await screen.findByText(/Good morning/)).toBeInTheDocument();
    expect(screen.queryByText(/Good afternoon/)).not.toBeInTheDocument();
  });

  it("route-run start time shows in the tenant zone", async () => {
    zone = "Asia/Tokyo"; // 16:00Z is 01:00 there, whatever zone the browser is in
    renderWithProviders(<DashboardPage />);
    expect(await screen.findByText(/^01:00/)).toBeInTheDocument();
  });

  // R-2858 (seat B): a cold load must not print a UTC word and then flip to the business's word.
  it("before /settings answers, no greeting word shows (a same-size placeholder holds the line)", async () => {
    const base = mockGet.getMockImplementation()!;
    mockGet.mockImplementation((url: string) =>
      url === "/settings" ? new Promise(() => {}) : base(url),
    );
    renderWithProviders(<DashboardPage />);
    expect(await screen.findByTestId("dashboard-greeting")).toHaveAttribute("aria-hidden", "true");
    expect(screen.queryByRole("heading", { name: /Good (morning|afternoon|evening)/ })).toBeNull();
  });

  it("when /settings fails, the greeting uses the browser's hour, not UTC", async () => {
    jest.spyOn(Date.prototype, "getHours").mockReturnValue(8); // the browser reads 08:00; UTC reads 16:00
    const base = mockGet.getMockImplementation()!;
    mockGet.mockImplementation((url: string) =>
      url === "/settings" ? Promise.reject(new Error("settings down")) : base(url),
    );
    renderWithProviders(<DashboardPage />);
    expect(await screen.findByRole("heading", { name: /Good morning/ })).toBeInTheDocument();
  });

  // R-2857 (seat A): a failed background re-read keeps the zone it already has.
  it("a failed /settings refetch keeps the business zone, not the browser's", async () => {
    jest.spyOn(Date.prototype, "getHours").mockReturnValue(20); // the browser reads 20:00 ("evening")
    const { queryClient } = renderWithProviders(<DashboardPage />);
    expect(await screen.findByRole("heading", { name: /Good morning/ })).toBeInTheDocument();
    const base = mockGet.getMockImplementation()!;
    mockGet.mockImplementation((url: string) =>
      url === "/settings" ? Promise.reject(new Error("settings down")) : base(url),
    );
    await act(() => queryClient.refetchQueries({ queryKey: ["settings"] }));
    expect(queryClient.getQueryState(["settings"])?.status).toBe("error");
    await act(() => new Promise((r) => setTimeout(r, 10))); // let the observers re-render
    expect(screen.getByRole("heading", { name: /Good morning/ })).toBeInTheDocument();
    expect(screen.getByText(/^10:00/)).toBeInTheDocument();
  });

  // W-1497 follow-up: the last zone this browser saw stands in while /settings is slow; the server's zone always wins.
  describe("a remembered zone", () => {
    const CHICAGO = "America/Chicago";
    const KOLKATA = "Asia/Kolkata"; // 21:30 at 16:00Z: evening
    const rememberZone = (tenant: string, z: string) =>
      window.localStorage.setItem("rf.dashboard.lastZone." + tenant, z);
    const rememberedZone = (tenant: string) =>
      window.localStorage.getItem("rf.dashboard.lastZone." + tenant);
    const settingsDown = (answer: () => Promise<unknown>) => {
      const base = mockGet.getMockImplementation()!;
      mockGet.mockImplementation((url: string) => (url === "/settings" ? answer() : base(url)));
    };

    it("greets at once from it while /settings has not answered", async () => {
      rememberZone("t-acme", CHICAGO);
      settingsDown(() => new Promise(() => {}));
      renderWithProviders(<DashboardPage />);
      expect(await screen.findByRole("heading", { name: /Good morning/ })).toBeInTheDocument();
    });

    it("is replaced by the server's zone once /settings answers", async () => {
      rememberZone("t-acme", KOLKATA);
      renderWithProviders(<DashboardPage />);
      expect(await screen.findByRole("heading", { name: /Good morning/ })).toBeInTheDocument();
      await act(() => new Promise((r) => setTimeout(r, 10)));
      expect(rememberedZone("t-acme")).toBe(CHICAGO);
    });

    it("still stands in when /settings fails, not the browser's hour", async () => {
      rememberZone("t-acme", CHICAGO);
      settingsDown(() => Promise.reject(new Error("settings down")));
      renderWithProviders(<DashboardPage />);
      expect(await screen.findByRole("heading", { name: /Good morning/ })).toBeInTheDocument();
    });
  });
});
