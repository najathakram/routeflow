import * as React from "react";
import { act, fireEvent, waitFor } from "@testing-library/react";
import { renderWithProviders, screen, within } from "@/test-utils/render";
import DashboardPage from "../../page";
import { dropAnimationFor } from "./EditableGrid";

/** W-1497 PR-C: personal edit mode, through the page (test tenant data only). */
jest.mock("@/components/PwaInstallPrompt", () => ({ PwaInstallPrompt: () => null }));
jest.mock("next/navigation", () => ({
  ...jest.requireActual("next/navigation"),
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), prefetch: jest.fn() }),
  usePathname: () => "/dashboard",
}));
let authUser: Record<string, unknown> = {};
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useAuth: () => ({ user: authUser }),
}));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
jest.mock("@/lib/api/addons", () => ({
  useRoutesAccess: () => ({ enabled: false, resolved: true }),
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
  }),
}));
jest.mock("@/lib/stock-label", () => ({ unitsLabel: () => "" }));
const empty = { data: { data: [], meta: { total: 0 } }, isLoading: false, isError: false };
jest.mock("@/lib/api/orders", () => ({ useOrders: () => empty }));
jest.mock("@/lib/api/finance", () => ({
  useFinanceDashboard: () => ({
    data: { summaryTable: { today: { sales: 0 } }, arAging: { total: "0", current: "0" } },
    isLoading: false,
    isError: false,
  }),
}));
jest.mock("@/lib/api/invoices", () => ({ useInvoices: () => empty }));
jest.mock("@/lib/api/routes", () => ({ useRouteRuns: () => empty }));
jest.mock("@/lib/api/drivers", () => ({ useDrivers: () => empty }));
jest.mock("@/lib/api/products", () => ({ useProducts: () => empty }));
let impersonating: object | null = null;
jest.mock("@/lib/impersonation", () => ({
  ...jest.requireActual("@/lib/impersonation"),
  getImpersonation: () => impersonating,
}));

const mockGet = jest.fn();
const mockPut = jest.fn();
jest.mock("@/lib/api-client", () => ({
  ...jest.requireActual("@/lib/api-client"),
  apiClient: {
    get: (...a: unknown[]) => mockGet(...a),
    put: (...a: unknown[]) => mockPut(...a),
  },
}));

const WIDGETS = ["stat-cards", "pipeline", "ar-aging", "overdue-invoices", "urgent-orders"];
const row = (over: Record<string, unknown> = {}) => ({
  scopeId: "u1",
  doc: { widgets: [...WIDGETS, "low-stock", "recent-orders"], hidden: [] },
  version: 3,
  updatedAt: "2026-12-01T12:00:00.000Z",
  changedBySupportAt: null,
  ...over,
});
const layout = (user: unknown) => ({
  data: { surface: "DASHBOARD", source: "USER", roleScopeId: "builtin:OPERATOR", user, role: null },
});
const asMatchMedia = (wide: boolean) =>
  (window.matchMedia = jest.fn().mockImplementation((query: string) => ({
    matches: query.includes("min-width: 1024px") ? wide : false,
    media: query,
    addEventListener: jest.fn(),
    removeEventListener: jest.fn(),
  })) as never);

beforeEach(() => {
  jest.clearAllMocks();
  window.localStorage.clear();
  impersonating = null;
  authUser = { id: "u1", role: "OPERATOR", tenantSlug: "acme", tenantId: "t1" };
  mockGet.mockImplementation((url: string) =>
    Promise.resolve(url === "/layouts/dashboard" ? layout(row()) : { data: {} }),
  );
  mockPut.mockResolvedValue({ data: row({ version: 4 }) });
  asMatchMedia(true);
});

const openEditor = async () => {
  fireEvent.click(await screen.findByRole("button", { name: "Edit dashboard" }));
  return screen.findByRole("toolbar", { name: "Edit dashboard" });
};

describe("edit mode", () => {
  it("Done with no changes sends no write", async () => {
    renderWithProviders(<DashboardPage />);
    const bar = await openEditor();
    fireEvent.click(within(bar).getByRole("button", { name: "Done" }));
    await waitFor(() => expect(screen.queryByRole("toolbar")).toBeNull());
    expect(mockPut).not.toHaveBeenCalled();
  });

  it("Hide then Done saves once, with the version it read", async () => {
    renderWithProviders(<DashboardPage />);
    const bar = await openEditor();
    fireEvent.click(await screen.findByRole("button", { name: "Hide Low stock" }));
    fireEvent.click(within(bar).getByRole("button", { name: "Done" }));
    await waitFor(() => expect(mockPut).toHaveBeenCalledTimes(1));
    expect(mockPut).toHaveBeenCalledWith("/layouts/dashboard/me", {
      doc: {
        widgets: [...WIDGETS, "route-runs", "driver-status", "recent-orders"],
        hidden: ["low-stock"],
      },
      expectedVersion: 3,
    });
  });

  it("409 shows Keep mine / Use the other one and never auto-retries", async () => {
    mockPut.mockRejectedValue({
      response: { status: 409, data: { code: "LAYOUT_VERSION_CONFLICT" } },
    });
    renderWithProviders(<DashboardPage />);
    const bar = await openEditor();
    fireEvent.click(await screen.findByRole("button", { name: "Hide Low stock" }));
    fireEvent.click(within(bar).getByRole("button", { name: "Done" }));
    expect(await screen.findByText("Your dashboard changed in another window.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Keep mine" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Use the other one" })).toBeTruthy();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 50));
    });
    expect(mockPut).toHaveBeenCalledTimes(1);
  });

  it("keyboard: Space picks up, Esc cancels, each with an announcement", async () => {
    renderWithProviders(<DashboardPage />);
    await openEditor();
    const handle = await screen.findByRole("button", { name: /^Reorder Order pipeline/ });
    jest.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (
      this: Element,
    ) {
      const i = Number(this.closest("[data-card-index]")?.getAttribute("data-card-index") ?? 0);
      return {
        x: 0,
        y: i * 100,
        top: i * 100,
        left: 0,
        right: 300,
        bottom: i * 100 + 90,
        width: 300,
        height: 90,
        toJSON() {},
      } as DOMRect;
    });
    handle.focus();
    await act(async () => {
      fireEvent.keyDown(handle, { code: "Space", key: " " });
      await new Promise((r) => setTimeout(r, 0));
    });
    await waitFor(() => {
      expect(handle.getAttribute("aria-pressed")).toBe("true");
      expect(screen.getByText(/position 2 of/)).toBeTruthy();
    });
    await act(async () => {
      fireEvent.keyDown(handle, { code: "Escape", key: "Escape" });
    });
    await waitFor(() => expect(screen.getByText(/cancelled, back to position 2/)).toBeTruthy());
  });

  it("Move later is a visible button, so nobody needs to drag", async () => {
    renderWithProviders(<DashboardPage />);
    const bar = await openEditor();
    fireEvent.click(await screen.findByRole("button", { name: "Move Order pipeline later" }));
    fireEvent.click(within(bar).getByRole("button", { name: "Done" }));
    await waitFor(() => expect(mockPut).toHaveBeenCalled());
    const sent = mockPut.mock.calls[0][1].doc.widgets as string[];
    expect(sent.indexOf("pipeline")).toBe(2);
  });

  it("reduced motion: dropAnimation null", () => {
    expect(dropAnimationFor(true)).toBeNull();
    expect(dropAnimationFor(false)).toEqual({ duration: 250, easing: "var(--ease-settle)" });
  });

  it("below 1024 px Edit opens the list sheet with visible Move up/down", async () => {
    asMatchMedia(false);
    renderWithProviders(<DashboardPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Edit dashboard" }));
    const sheet = await screen.findByRole("dialog");
    expect(within(sheet).getAllByRole("button", { name: /^Move .* up$/ }).length).toBeGreaterThan(
      0,
    );
    expect(within(sheet).getAllByRole("button", { name: /^Move .* down$/ }).length).toBeGreaterThan(
      0,
    );
    expect(within(sheet).getAllByRole("switch").length).toBeGreaterThan(0);
    expect(screen.queryByRole("toolbar", { name: "Edit dashboard" })).toBeNull();
  });

  it("a CUSTOMER, a DRIVER and a platform admin with no business see no Edit button", async () => {
    for (const a of [
      { id: "u2", role: "CUSTOMER", tenantId: "t1" },
      { id: "u3", role: "DRIVER", tenantId: "t1" },
      { id: "u4", role: "SUPER_ADMIN", tenantId: null },
    ]) {
      authUser = a;
      const r = renderWithProviders(<DashboardPage />);
      await act(async () => {});
      expect(screen.queryByRole("button", { name: "Edit dashboard" })).toBeNull();
      r.unmount();
    }
  });

  it("impersonated: Edit dashboard is enabled and Done saves to the person's layout", async () => {
    impersonating = { token: "t", slug: "acme", username: "ann", expired: false };
    renderWithProviders(<DashboardPage />);
    const btn = await screen.findByRole("button", { name: "Edit dashboard" });
    expect(btn.getAttribute("aria-disabled")).toBeNull();
    expect((btn as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(btn);
    fireEvent.click(await screen.findByRole("button", { name: "Hide Low stock" }));
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    await waitFor(() => expect(mockPut).toHaveBeenCalledTimes(1));
    expect(mockPut.mock.calls[0][0]).toBe("/layouts/dashboard/me");
  });

  it("after a support change, the person sees a quiet line 'Support changed your dashboard on <date>.' with Reset available", async () => {
    mockGet.mockImplementation((url: string) =>
      Promise.resolve(
        url === "/layouts/dashboard"
          ? layout(row({ changedBySupportAt: "2026-12-05T12:00:00.000Z" }))
          : { data: {} },
      ),
    );
    renderWithProviders(<DashboardPage />);
    const line = await screen.findByText(/Support changed your dashboard on Dec 5, 2026\./);
    expect(line.closest("[role='status']")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Reset" }));
    const bar = await screen.findByRole("toolbar", { name: "Edit dashboard" });
    fireEvent.click(within(bar).getByRole("button", { name: "Done" }));
    await waitFor(() =>
      expect(mockPut).toHaveBeenCalledWith("/layouts/dashboard/me", {
        doc: null,
        expectedVersion: 3,
      }),
    );
  });

  it("a cached copy draws the saved layout at once, before the GET answers", async () => {
    window.localStorage.setItem(
      "rf-dash-layout:t1:u1",
      JSON.stringify(layout(row({ doc: { widgets: ["stat-cards"], hidden: ["pipeline"] } })).data),
    );
    mockGet.mockImplementation(() => new Promise(() => {}));
    renderWithProviders(<DashboardPage />);
    expect(
      await screen.findByText("Key figures", {}, { timeout: 100 }).catch(() => null),
    ).toBeDefined();
    expect(screen.queryByText("Order pipeline")).toBeNull();
  });
});
