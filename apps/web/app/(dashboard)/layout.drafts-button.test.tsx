import * as React from "react";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { I18nProvider } from "@/lib/i18n";
import { createTestQueryClient } from "@/test-utils/render";
import { setCounterCartBusy } from "@/lib/counter-cart-signal";
import DashboardLayout from "./layout";

/**
 * W-1765: the parked-drafts button has one place, the dashboard header, on every page. It used to float over the page
 * unless that page made room for it. Proven on the real shell with the real DraftDock; the till has its own Parked
 * button. jsdom has no layout: the widths are checked by hand at 390, 768 and 1440.
 */
const COUNTER = "/orders/counter-sale";
const mockPush = jest.fn();
let mockPath = "/orders";
let mockRole = "OPERATOR";
let mockLimited = false;
let mockDriveMode = false;
let mockDrafts: unknown[] = [];
jest.mock("next/navigation", () => ({
  usePathname: () => mockPath,
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ push: mockPush, replace: jest.fn(), prefetch: jest.fn() }),
}));
jest.mock("@/lib/staff-access", () => ({
  ...jest.requireActual("@/lib/staff-access"),
  StaffAccessProvider: ({ children }: { children: React.ReactNode }) => children,
  useStaffAccess: () => ({ limited: mockLimited, mayRecordPayments: false }),
}));
jest.mock("@/lib/auth-context", () => ({
  useOptionalAuth: () => null,
  useAuth: () => ({
    isAuthenticated: true,
    isLoading: false,
    user: { id: "u1", role: mockRole, username: "ada.clerk", email: "a@example.com" },
    logout: jest.fn(),
  }),
}));
jest.mock("@/lib/api/drafts", () => ({
  useDrafts: () => ({ data: mockDrafts }),
  useDeleteDraft: () => ({ mutate: jest.fn(), isPending: false }),
}));
jest.mock("@/components/insights/use-insights-access", () => ({ useInsightsAccess: () => false }));
jest.mock("@/lib/api/counter-sale", () => ({ useCounterSaleGate: () => ({ showButton: true }) }));
jest.mock("@/components/tenant-provider", () => ({
  useTenant: () => ({ branding: { businessName: "Acme Wholesale" } }),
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
jest.mock("@/lib/api/authorizations", () => ({ useExpiringAuthorizations: () => ({ data: [] }) }));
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
  useDriveMode: () => ({ driveMode: mockDriveMode, setDriveMode: jest.fn() }),
}));
jest.mock("@/lib/presence-cookies", () => ({
  setLastPortalCookie: jest.fn(),
  setOpPresenceCookie: jest.fn(),
  clearOpPresenceCookie: jest.fn(),
  hasOpPresence: () => true,
  hasBuyerPresence: () => false,
}));
jest.mock("@/components/TenantLogo", () => ({ TenantLogo: () => <span>logo</span> }));
jest.mock("@/components/CommandPalette", () => ({
  CommandPalette: () => null,
  useCommandPalette: () => ({ open: false, setOpen: jest.fn() }),
}));
jest.mock("@/components/ReadOnlyBanner", () => ({ ReadOnlyBanner: () => null }));
jest.mock("./_components/gates/RouteGuard", () => ({
  RouteGuard: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

const draft = (id: string) => ({
  id,
  kind: "ORDER",
  title: null,
  customerName: `Cust ${id}`,
  payload: { lineItems: [{ productId: "p1" }] },
  updatedAt: new Date().toISOString(),
});

function mount(path: string) {
  const client = createTestQueryClient();
  const ui = () => (
    <QueryClientProvider client={client}>
      <I18nProvider>
        <DashboardLayout>
          <div>page body</div>
        </DashboardLayout>
      </I18nProvider>
    </QueryClientProvider>
  );
  mockPath = path;
  const view = render(ui());
  return {
    ...view,
    go: (next: string) => {
      mockPath = next;
      view.rerender(ui());
    },
  };
}

/** Anything that names the parked drafts, whichever words it uses, so a floating one is found too. */
const draftButtons = () => screen.queryAllByRole("button", { name: /^Drafts \(|parked draft/ });
const inHeader = () =>
  within(screen.getByRole("banner")).getByRole("button", { name: /^Drafts \(/ });

beforeEach(() => {
  mockPush.mockClear();
  mockRole = "OPERATOR";
  mockLimited = false;
  mockDriveMode = false;
  mockDrafts = [draft("d1"), draft("d2")];
});
afterEach(() => {
  cleanup();
  act(() => setCounterCartBusy(false));
  localStorage.clear();
  sessionStorage.clear();
});

describe("the parked-drafts button sits in the dashboard header (W-1765)", () => {
  it.each([
    "/orders",
    "/orders/o1",
    "/customers",
    "/invoices/new",
    "/products/p1",
    "/settings/tax",
  ])("%s: it is in the header and nowhere else", (path) => {
    mount(path);
    expect(draftButtons()).toEqual([inHeader()]);
    expect(inHeader()).toHaveAccessibleName("Drafts (2)");
  });

  it("orders, the till, orders again: the button is back in the header", () => {
    const { go } = mount("/orders");
    go(COUNTER);
    expect(draftButtons()).toEqual([]); // the till's own Parked button lists the drafts
    go("/orders");
    expect(draftButtons()).toEqual([inHeader()]);
  });

  it("nothing parked: no button, and its place takes no room", () => {
    mockDrafts = [];
    mount("/orders");
    expect(draftButtons()).toEqual([]);
    expect(screen.getByTestId("draft-dock-slot")).toBeEmptyDOMElement();
  });

  it.each([
    ["staff with an invoicing access", () => (mockLimited = true)],
    ["a customer", () => (mockRole = "CUSTOMER")],
  ])("%s never sees it", (_who, become) => {
    become();
    mount("/invoices");
    expect(draftButtons()).toEqual([]);
  });

  it("Resume still asks before it leaves a sale that is being recorded", () => {
    mount("/orders");
    fireEvent.click(inHeader());
    act(() => setCounterCartBusy(true));
    fireEvent.click(screen.getAllByRole("button", { name: "Resume" })[0]);
    expect(mockPush).not.toHaveBeenCalled();
  });

  it("on a phone it shows the icon and the count, keeps its size, and the drive pill gives way", () => {
    mockDriveMode = true;
    mount("/orders");
    const slot = screen.getByTestId("draft-dock-slot");
    expect(slot).toHaveClass("shrink-0");
    expect(slot).toHaveClass("max-lg:[&_.dd-icon]:inline", "max-lg:[&_.dd-word]:sr-only");
    expect(inHeader()).toHaveClass("min-h-[44px]");
    const pill = screen.getByTitle("Exit drive mode");
    expect(pill).toHaveTextContent("Drive mode"); // still named when the words are hidden
    expect(pill.querySelector(".dm-word")).toHaveTextContent("Drive mode");
    // min-w-fit: the row never gets narrower than the pill, so the drafts button beside it can't cover the pill.
    expect(pill.parentElement).toHaveClass("max-xl:[&_.dm-word]:sr-only", "min-w-fit");
  });
});
