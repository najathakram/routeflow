import * as React from "react";
import { act, render, screen } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { I18nProvider } from "@/lib/i18n";
import { createTestQueryClient } from "@/test-utils/render";
import DashboardLayout from "./layout";

/** W-1812: a signed-out visitor on a dashboard page is sent to sign-in with that page kept as ?redirect=. */

const mockPush = jest.fn();
let mockLoading = false;
jest.mock("next/navigation", () => ({
  usePathname: () => "/settings/billing",
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ push: mockPush, replace: jest.fn(), prefetch: jest.fn() }),
}));
jest.mock("@/lib/auth-context", () => ({
  // BO-07: the gate reads the role from the optional context to decide whether to ask for permissions; none here.
  useOptionalAuth: () => null,
  useAuth: () => ({
    isAuthenticated: false,
    isLoading: mockLoading,
    user: null,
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
  CommandPalette: () => null,
  useCommandPalette: () => ({ open: false, setOpen: jest.fn() }),
}));
jest.mock("@/components/PwaInstallPrompt", () => ({ PwaInstallPrompt: () => null }));
jest.mock("@/components/DraftDock", () => ({ DraftDock: () => null }));
jest.mock("@/components/ReadOnlyBanner", () => ({ ReadOnlyBanner: () => null }));
jest.mock("./_components/gates/RouteGuard", () => ({
  RouteGuard: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

describe("DashboardLayout AuthGuard (W-1812)", () => {
  it("sends a signed-out visitor to /login with the page and its query kept", () => {
    window.history.pushState({}, "", "/settings/billing?from=payment-notice");
    render(
      <QueryClientProvider client={createTestQueryClient()}>
        <I18nProvider>
          <DashboardLayout>
            <div>page body</div>
          </DashboardLayout>
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(mockPush).toHaveBeenCalledWith(
      "/login?redirect=%2Fsettings%2Fbilling%3Ffrom%3Dpayment-notice",
    );
  });

  it("W-2741: while the session is being checked it says so after 3 s, and nobody is sent to sign-in", () => {
    jest.useFakeTimers();
    mockLoading = true;
    mockPush.mockClear();
    render(
      <QueryClientProvider client={createTestQueryClient()}>
        <I18nProvider>
          <DashboardLayout>
            <div>page body</div>
          </DashboardLayout>
        </I18nProvider>
      </QueryClientProvider>,
    );
    act(() => void jest.advanceTimersByTime(2_999));
    expect(screen.getByRole("status")).toBeEmptyDOMElement();
    act(() => void jest.advanceTimersByTime(1));
    expect(screen.getByRole("status")).toHaveTextContent("Connecting to RouteFlow…");
    expect(mockPush).not.toHaveBeenCalled();
    jest.useRealTimers();
    mockLoading = false;
  });
});
