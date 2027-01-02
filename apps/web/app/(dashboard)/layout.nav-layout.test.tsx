import * as React from "react";
import { act, render, screen, fireEvent, cleanup, waitFor, within } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { I18nProvider } from "@/lib/i18n";
import { createTestQueryClient } from "@/test-utils/render";
import type { NavEntry } from "./_components/nav-config";
import { navLeaves, quickActions } from "./_components/nav-index";
import DashboardLayout from "./layout";

// SA-1228 F-2: the business's saved layout hides a page from the SIDEBAR only. The palette, the g keys and the quick
// actions keep the full visible menu, so hiding is never a permission (L-305).

let mockPath = "/orders";
const mockPush = jest.fn();
let paletteNav: NavEntry[] = [];
let paletteInvoicesOnly: boolean | undefined;
let mockHidden = ["/orders"];
const mockGet = jest.fn();
jest.mock("@/lib/api-client", () => ({
  ...jest.requireActual("@/lib/api-client"),
  apiClient: { get: (...a: unknown[]) => mockGet(...a) },
}));
// W-3531: this suite has no server, so an operator's access read would wait for ever.
jest.mock("@/lib/staff-access", () => ({
  ...jest.requireActual("@/lib/staff-access"),
  StaffAccessProvider: ({ children }: { children: React.ReactNode }) => children,
}));
jest.mock("next/navigation", () => ({
  usePathname: () => mockPath,
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ push: mockPush, replace: jest.fn(), prefetch: jest.fn() }),
}));
jest.mock("@/components/insights/use-insights-access", () => ({
  useInsightsAccess: () => false,
}));
jest.mock("@/lib/api/nav-layout", () => ({
  useNavLayout: () => ({ data: { pinned: [], order: [], hidden: mockHidden } }),
}));
jest.mock("@/lib/api/counter-sale", () => ({
  useCounterSaleGate: () => ({ showButton: false }),
}));
jest.mock("@/lib/auth-context", () => ({
  // W-3689: the cost eye reads the role from the optional context to decide whether to ask for permissions; none here.
  useOptionalAuth: () => null,
  useAuth: () => ({
    isAuthenticated: true,
    isLoading: false,
    user: { id: "u1", role: "OPERATOR", firstName: "Ada", lastName: "Op", email: "a@example.com" },
    logout: jest.fn(),
  }),
}));
jest.mock("@/lib/api/billing", () => ({
  useSubscription: () => ({ data: { flags: [] }, isSuccess: true, isError: false }),
}));
jest.mock("@/lib/api/tobacco", () => ({
  useHasAddon: () => false,
  useTenantAddons: () => ({ isLoading: false }),
}));
jest.mock("@/lib/api/addons", () => ({
  SALES_AGENTS_ADDON: "sales_agents",
  useRoutesAccess: () => ({ enabled: true, resolved: true }),
  useDeliveryAccess: () => ({ enabled: true, resolved: true }),
}));
jest.mock("@/lib/api/tracked-categories", () => ({
  useTrackedCategories: () => ({ data: [], isLoading: false }),
}));
jest.mock("@/lib/api/authorizations", () => ({
  useExpiringAuthorizations: () => ({ data: [] }),
}));
jest.mock("@/lib/api/portal-approvals", () => ({
  usePendingPortalApprovals: () => ({ data: [] }),
}));
jest.mock("@/lib/hooks/useRealtimeUpdates", () => ({ useRealtimeUpdates: () => undefined }));
jest.mock("@/lib/hooks/useNotifications", () => ({
  useNotifications: () => ({
    notifications: [],
    unreadCount: 0,
    markAllRead: jest.fn(),
    clear: jest.fn(),
  }),
}));
jest.mock("@/lib/drive-mode", () => ({
  useDriveMode: () => ({ driveMode: false, setDriveMode: jest.fn() }),
}));
jest.mock("@/lib/presence-cookies", () => ({ setLastPortalCookie: jest.fn() }));
jest.mock("@/components/TenantLogo", () => ({ TenantLogo: () => <span>logo</span> }));
jest.mock("@/components/CommandPalette", () => ({
  CommandPalette: ({ nav, invoicesOnly }: { nav: NavEntry[]; invoicesOnly?: boolean }) => {
    paletteNav = nav;
    paletteInvoicesOnly = invoicesOnly;
    return null;
  },
  useCommandPalette: () => ({ open: false, setOpen: jest.fn() }),
}));
jest.mock("@/components/PwaInstallPrompt", () => ({ PwaInstallPrompt: () => null }));
jest.mock("@/components/DraftDock", () => ({ DraftDock: () => null }));
jest.mock("@/components/ReadOnlyBanner", () => ({ ReadOnlyBanner: () => null }));
jest.mock("./_components/gates/RouteGuard", () => ({
  RouteGuard: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

function renderShell() {
  return render(
    <QueryClientProvider client={createTestQueryClient()}>
      <I18nProvider>
        <DashboardLayout>
          <div>page body</div>
        </DashboardLayout>
      </I18nProvider>
    </QueryClientProvider>,
  );
}

beforeEach(() => mockGet.mockRejectedValue(new Error("offline")));
afterEach(() => {
  mockHidden = ["/orders"];
  mockGet.mockReset();
  cleanup();
  localStorage.clear();
  mockPush.mockClear();
});

describe("SA-1228 F-2: a hidden page is hidden from the menu, never blocked", () => {
  it("the page still renders and the sidebar has no All Orders link", () => {
    renderShell();
    expect(screen.getByText("page body")).toBeInTheDocument();
    expect(within(screen.getByTestId("sidebar-aside")).queryByText("All Orders")).toBeNull();
  });

  it("the palette keeps /orders and New Order, and g then o still opens /orders", () => {
    renderShell();
    expect(navLeaves(paletteNav).map((l) => l.href)).toContain("/orders");
    expect(quickActions(paletteNav, { staff: true, readOnly: false }).map((a) => a.id)).toContain(
      "act-new-order",
    );
    fireEvent.keyDown(window, { key: "g" });
    fireEvent.keyDown(window, { key: "o" });
    expect(mockPush).toHaveBeenCalledWith("/orders");
  });
});

describe("W-2923: Past orders in the sidebar of an Invoices only business", () => {
  const shell = (mode: string, orders: () => Promise<unknown>) => {
    mockHidden = [];
    mockGet.mockImplementation((url: string) =>
      url === "/settings"
        ? Promise.resolve({ data: { invoiceStartMode: mode } })
        : url === "/orders"
          ? orders()
          : Promise.reject(new Error("offline")),
    );
    renderShell();
    return within(screen.getByTestId("sidebar-aside"));
  };
  const total = (n: number) => () => Promise.resolve({ data: { data: [], meta: { total: n } } });
  const orderReads = () => mockGet.mock.calls.filter(([url]) => url === "/orders");

  it("names how many orders are open, counted as the dashboard counts them", async () => {
    const aside = shell("invoices_only", total(12));
    expect(await aside.findByText("Past orders · 12 open")).toBeInTheDocument();
    expect(aside.queryByText("Dispatch")).toBeNull();
    expect(aside.queryByText("Routes")).toBeNull();
    expect(paletteInvoicesOnly).toBe(true);
    expect(navLeaves(paletteNav).map((l) => l.label)).toContain("Routes");
    expect(orderReads()[0][1]).toEqual({ params: { statusGroup: "ACTIVE", page: 1, limit: 1 } });
  });

  it.each([
    ["none are open", total(0)],
    ["the count can't load", () => Promise.reject(new Error("down"))],
  ])("shows no number when %s", async (_name, orders) => {
    const aside = shell("invoices_only", orders);
    expect(await aside.findByText("Past orders")).toBeInTheDocument();
    await waitFor(() => expect(orderReads()).toHaveLength(1));
    expect(aside.queryByText(/open$/)).toBeNull();
  });

  it.each(["chooser", "sale"])("%s keeps the full menu and counts nothing", async (mode) => {
    const aside = shell(mode, total(12));
    await waitFor(() => expect(mockGet).toHaveBeenCalledWith("/settings"));
    await act(async () => {});
    expect(aside.getByText("All Orders")).toBeInTheDocument();
    expect(aside.getByText("Dispatch")).toBeInTheDocument();
    expect(paletteInvoicesOnly).toBe(false);
    expect(orderReads()).toHaveLength(0);
  });
});
