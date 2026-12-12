import * as React from "react";
import { act, fireEvent, waitFor } from "@testing-library/react";
import { renderWithProviders, screen, within } from "@/test-utils/render";
import DashboardPage from "../../page";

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
const mockOrders = jest.fn();
jest.mock("@/lib/api/orders", () => ({
  useOrders: (...a: unknown[]) => (mockOrders(...a), empty),
}));
let shipAccount = false;
jest.mock("@/lib/tenant-features", () => ({
  useTenantFeatures: () => ({
    isLoading: false,
    data: shipAccount
      ? {
          capabilities: {
            fulfilment: {
              methods: ["SHIP"],
              staffDefault: "SHIP",
              portalMethods: [],
              portalDefault: null,
              counter: "off",
              fleet: false,
              staffOpensAs: "order",
              consistent: true,
            },
          },
        }
      : undefined,
  }),
}));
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
const mockProducts = jest.fn();
jest.mock("@/lib/api/products", () => ({
  useProducts: (...a: unknown[]) => (mockProducts(...a), empty),
}));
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
const asMatchMedia = (wide: boolean, reduced = false) =>
  (window.matchMedia = jest.fn().mockImplementation((query: string) => ({
    matches: query.includes("min-width: 1024px")
      ? wide
      : query.includes("reduce")
        ? reduced
        : false,
    media: query,
    addEventListener: jest.fn(),
    removeEventListener: jest.fn(),
  })) as never);

beforeEach(() => {
  jest.clearAllMocks();
  window.localStorage.clear();
  impersonating = null;
  shipAccount = false;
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
        widgets: [...WIDGETS, "route-runs", "driver-status", "ops-figures", "recent-orders"],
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

  describe("motion while a card is held", () => {
    const cards = () => Array.from(document.querySelectorAll<HTMLElement>("[data-card-index]"));
    const holdAndMove = async () => {
      renderWithProviders(<DashboardPage />);
      await openEditor();
      const handle = await screen.findByRole("button", { name: /^Reorder Order pipeline/ });
      jest.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (
        this: Element,
      ) {
        const i = Number(this.closest("[data-card-index]")?.getAttribute("data-card-index") ?? 0);
        const top = i * 100;
        return {
          x: 0,
          y: top,
          top,
          left: 0,
          right: 300,
          bottom: top + 90,
          width: 300,
          height: 90,
          toJSON() {},
        } as DOMRect;
      });
      handle.focus();
      for (const code of ["Space", "ArrowDown"]) {
        await act(async () => {
          fireEvent.keyDown(handle, { code, key: code === "Space" ? " " : code });
          await new Promise((r) => setTimeout(r, 0));
        });
      }
      return handle.closest("[data-card-index]") as HTMLElement;
    };

    it("normal motion (control): the held card lifts and the neighbours shift with a transition", async () => {
      const held = await holdAndMove();
      expect(held.style.transform).toMatch(/scaleX\(1\.02\)/);
      expect(cards().some((c) => c.style.transition.includes("transform"))).toBe(true);
    });

    it("reduced motion: the held card does not scale and no card has a transition", async () => {
      asMatchMedia(true, true);
      const held = await holdAndMove();
      expect(held.style.transform).not.toMatch(/scaleX\(1\.02\)/);
      expect(cards().every((c) => c.style.transition === "")).toBe(true);
    });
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
    mockGet.mockImplementation(() => new Promise(() => {}));
    const cached = (doc: unknown) =>
      window.localStorage.setItem(
        "rf-dash-layout:t1:u1",
        JSON.stringify(layout(row({ doc })).data),
      );
    cached({ widgets: ["stat-cards", "pipeline"], hidden: [] });
    const a = renderWithProviders(<DashboardPage />);
    expect(await screen.findByTestId(/pipeline-(strip|skeleton)/)).toBeTruthy();
    a.unmount();
    cached({ widgets: ["stat-cards"], hidden: ["pipeline"] });
    renderWithProviders(<DashboardPage />);
    expect(await screen.findByText("Today's revenue")).toBeTruthy();
    expect(screen.queryByTestId(/pipeline-(strip|skeleton)/)).toBeNull();
  });

  it("no Edit before the layout is read; reserved slots stand in and nothing hidden fetches", async () => {
    let answer: (v: unknown) => void = () => {};
    mockGet.mockImplementation((url: string) =>
      url === "/layouts/dashboard"
        ? new Promise((r) => (answer = r))
        : Promise.resolve({ data: {} }),
    );
    renderWithProviders(<DashboardPage />);
    expect(await screen.findAllByTestId("widget-reserved")).not.toHaveLength(0);
    // the real row grouping: AR aging and Overdue invoices sit across in the two-up row, as the drawn area has them
    const at = (id: string) => document.querySelector(`[data-reserved="${id}"]`) as HTMLElement;
    expect(at("ar-aging").parentElement).toBe(at("overdue-invoices").parentElement);
    expect(at("ar-aging").parentElement?.className).toMatch(/lg:grid-cols-2/);
    // and in the default order
    const order = screen
      .getAllByTestId("widget-reserved")
      .map((n) => n.getAttribute("data-reserved"));
    expect(order.slice(0, 4)).toEqual(["stat-cards", "pipeline", "ar-aging", "overdue-invoices"]);
    expect(screen.queryByRole("button", { name: "Edit dashboard" })).toBeNull();
    expect(screen.queryByTestId("pipeline-strip")).toBeNull();
    await act(async () => {
      answer(
        layout(
          row({
            doc: { widgets: ["recent-orders", "pipeline"], hidden: ["stat-cards", "low-stock"] },
          }),
        ),
      );
    });
    expect(await screen.findByRole("button", { name: "Edit dashboard" })).toBeTruthy();
    expect(screen.queryAllByTestId("widget-reserved")).toHaveLength(0);
    expect(screen.queryByText("Low stock")).toBeNull();
    // low stock and the key figures are both hidden: the products read never ran
    const on = mockProducts.mock.calls.filter((c) => (c[1] as { enabled?: boolean })?.enabled);
    expect(on).toEqual([]);
  });

  it("a reordered saved doc: reserved slots hold the default order, then the area follows the saved order", async () => {
    let answer: (v: unknown) => void = () => {};
    mockGet.mockImplementation((url: string) =>
      url === "/layouts/dashboard"
        ? new Promise((r) => (answer = r))
        : Promise.resolve({ data: {} }),
    );
    renderWithProviders(<DashboardPage />);
    await screen.findAllByTestId("widget-reserved");
    // nothing is known yet: the slots stand in the built-in order
    const ids = () => screen.getAllByTestId("widget-reserved").map((n) => n.dataset.reserved);
    expect(ids().indexOf("stat-cards")).toBeLessThan(ids().indexOf("pipeline"));
    await act(async () => {
      answer(
        layout(
          row({
            doc: {
              widgets: ["pipeline", "stat-cards", "ar-aging", "overdue-invoices"],
              hidden: ["low-stock", "driver-status"],
            },
          }),
        ),
      );
    });
    await screen.findByRole("button", { name: "Edit dashboard" });
    expect(screen.queryAllByTestId("widget-reserved")).toHaveLength(0);
    const strip = screen.getByTestId(/pipeline-(strip|skeleton)/);
    const stats = screen.getByTestId("dashboard-stats");
    // the saved order: the pipeline now sits above the key figures
    expect(strip.compareDocumentPosition(stats) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.queryByText("Low stock")).toBeNull();
  });

  it("a shipping-account operator with no cached copy: the reserved key figures send no order read and keep their three slots", async () => {
    shipAccount = true;
    mockGet.mockImplementation((url: string) =>
      url === "/layouts/dashboard" ? new Promise(() => {}) : Promise.resolve({ data: {} }),
    );
    renderWithProviders(<DashboardPage />);
    await screen.findAllByTestId("widget-reserved");
    const on = mockOrders.mock.calls.filter((c) => (c[1] as { enabled?: boolean })?.enabled);
    expect(on).toEqual([]);
    expect(screen.getAllByTestId("stat-skeleton").length).toBeGreaterThanOrEqual(3);
  });

  it("the arrow keys really move a widget", async () => {
    renderWithProviders(<DashboardPage />);
    const bar = await openEditor();
    const handle = await screen.findByRole("button", { name: /^Reorder Order pipeline/ });
    jest.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (
      this: Element,
    ) {
      const i = Number(this.closest("[data-card-index]")?.getAttribute("data-card-index") ?? 0);
      const top = i * 100;
      return {
        x: 0,
        y: top,
        top,
        left: 0,
        right: 300,
        bottom: top + 90,
        width: 300,
        height: 90,
        toJSON() {},
      } as DOMRect;
    });
    handle.focus();
    const key = async (code: string) =>
      act(async () => {
        fireEvent.keyDown(handle, { code, key: code === "Space" ? " " : code });
        await new Promise((r) => setTimeout(r, 0));
      });
    await key("Space");
    await key("ArrowDown");
    await key("Space");
    fireEvent.click(within(bar).getByRole("button", { name: "Done" }));
    await waitFor(() => expect(mockPut).toHaveBeenCalled());
    const sent = mockPut.mock.calls[0][1].doc.widgets as string[];
    expect(sent.indexOf("pipeline")).toBeGreaterThan(1);
  });

  it("the 'changed in another window' dialog closes with Esc, sending nothing", async () => {
    mockPut.mockRejectedValue({
      response: { status: 409, data: { code: "LAYOUT_VERSION_CONFLICT" } },
    });
    renderWithProviders(<DashboardPage />);
    const bar = await openEditor();
    fireEvent.click(await screen.findByRole("button", { name: "Hide Low stock" }));
    fireEvent.click(within(bar).getByRole("button", { name: "Done" }));
    const dialog = await screen.findByRole("dialog");
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
      fireEvent.keyDown(dialog, { key: "Escape", code: "Escape" });
    });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.getByRole("toolbar", { name: "Edit dashboard" })).toBeTruthy();
    expect(mockPut).toHaveBeenCalledTimes(1);
  });

  it("at 390 the Edit button and the support line's Reset are 44 px tall", async () => {
    mockGet.mockImplementation((url: string) =>
      Promise.resolve(
        url === "/layouts/dashboard"
          ? layout(row({ changedBySupportAt: "2026-12-05T12:00:00.000Z" }))
          : { data: {} },
      ),
    );
    renderWithProviders(<DashboardPage />);
    const edit = await screen.findByRole("button", { name: "Edit dashboard" });
    expect(edit.className).toMatch(/max-lg:h-11/);
    expect(screen.getByRole("button", { name: "Reset" }).className).toMatch(/max-lg:h-11/);
  });

  it("a failed Undo after Done says so", async () => {
    mockPut
      .mockResolvedValueOnce({ data: row({ version: 4 }) })
      .mockRejectedValueOnce(new Error("offline"));
    renderWithProviders(<DashboardPage />);
    const bar = await openEditor();
    fireEvent.click(await screen.findByRole("button", { name: "Hide Low stock" }));
    fireEvent.click(within(bar).getByRole("button", { name: "Done" }));
    await screen.findByText("Dashboard saved");
    const undos = screen.getAllByRole("button", { name: "Undo" });
    fireEvent.click(undos[undos.length - 1]);
    expect(await screen.findByText(/Couldn.t undo your dashboard change/)).toBeTruthy();
  });
});

describe("edit mode: focus, announcements, hint and toasts (Beta 2)", () => {
  const live = () => document.querySelector("[id^='DndLiveRegion']")?.textContent ?? "";
  const rects = () =>
    jest.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (
      this: Element,
    ) {
      const i = Number(this.closest("[data-card-index]")?.getAttribute("data-card-index") ?? 0);
      const top = i * 100;
      return {
        x: 0,
        y: top,
        top,
        left: 0,
        right: 300,
        bottom: top + 90,
        width: 300,
        height: 90,
        toJSON() {},
      } as DOMRect;
    });
  const key = async (el: HTMLElement, code: string) =>
    act(async () => {
      fireEvent.keyDown(el, { code, key: code === "Space" ? " " : code });
      await new Promise((r) => setTimeout(r, 0));
    });
  const esc = async (el: Element) =>
    act(async () => {
      await new Promise((r) => setTimeout(r, 20));
      fireEvent.keyDown(el, { key: "Escape", code: "Escape" });
    });

  it("entering edit mode focuses the bar's first control", async () => {
    renderWithProviders(<DashboardPage />);
    await openEditor();
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole("button", { name: "Add widget" })),
    );
  });

  it("Esc on the Add widgets sheet returns focus to Add widget", async () => {
    renderWithProviders(<DashboardPage />);
    const bar = await openEditor();
    const add = within(bar).getByRole("button", { name: "Add widget" });
    add.focus();
    fireEvent.click(add);
    await esc(await screen.findByRole("dialog"));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(add));
  });

  it("Esc on the 'changed in another window' prompt returns focus to Done", async () => {
    mockPut.mockRejectedValue({
      response: { status: 409, data: { code: "LAYOUT_VERSION_CONFLICT" } },
    });
    renderWithProviders(<DashboardPage />);
    const bar = await openEditor();
    fireEvent.click(await screen.findByRole("button", { name: "Hide Low stock" }));
    const done = within(bar).getByRole("button", { name: "Done" });
    done.focus();
    fireEvent.click(done);
    await esc(await screen.findByRole("dialog"));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole("button", { name: "Done" })),
    );
  });

  it("Esc on the phone sheet returns focus to Edit dashboard", async () => {
    asMatchMedia(false);
    renderWithProviders(<DashboardPage />);
    const edit = await screen.findByRole("button", { name: "Edit dashboard" });
    edit.focus();
    fireEvent.click(edit);
    await esc(await screen.findByRole("dialog"));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole("button", { name: "Edit dashboard" })),
    );
  });

  it("pick-up says 'Picked up', and 'Moved to position' only after a move", async () => {
    renderWithProviders(<DashboardPage />);
    await openEditor();
    const handle = await screen.findByRole("button", { name: /^Reorder Order pipeline/ });
    rects();
    handle.focus();
    await key(handle, "Space");
    expect(live()).toMatch(/Picked up Order pipeline, position 2 of/);
    await key(handle, "ArrowDown");
    expect(live()).toMatch(/Moved to position 3 of/);
  });

  it("the 'Already using the default' hint clears as soon as the draft differs", async () => {
    mockGet.mockImplementation((url: string) =>
      Promise.resolve(url === "/layouts/dashboard" ? layout(null) : { data: {} }),
    );
    renderWithProviders(<DashboardPage />);
    const bar = await openEditor();
    expect(within(bar).getByText("Already using the default")).toBeTruthy();
    fireEvent.click(await screen.findByRole("button", { name: "Hide Low stock" }));
    expect(within(bar).queryByText("Already using the default")).toBeNull();
    fireEvent.click(within(bar).getByRole("button", { name: "Reset" }));
    expect(within(bar).getByText("Already using the default")).toBeTruthy();
    fireEvent.click(within(bar).getByRole("button", { name: "Done" }));
    await waitFor(() => expect(screen.queryByRole("toolbar")).toBeNull());
    expect(mockPut).not.toHaveBeenCalled();
  });

  it("toasts replace each other: a second hide never stacks a second 'hidden' toast", async () => {
    renderWithProviders(<DashboardPage />);
    await openEditor();
    fireEvent.click(await screen.findByRole("button", { name: "Hide Low stock" }));
    fireEvent.click(await screen.findByRole("button", { name: "Hide Order pipeline" }));
    expect(await screen.findAllByText(/hidden$/)).toHaveLength(1);
    expect(screen.queryByText("Low stock hidden")).toBeNull();
  });
});

describe("edit mode: second Beta 2 round", () => {
  const live = () => document.querySelector("[id^='DndLiveRegion']")?.textContent ?? "";
  const press = async (el: HTMLElement, code: string) =>
    act(async () => {
      fireEvent.keyDown(el, { code, key: code === "Space" ? " " : code });
      await new Promise((r) => setTimeout(r, 0));
    });

  it("a move back to the starting slot still says 'Moved to position'", async () => {
    renderWithProviders(<DashboardPage />);
    await openEditor();
    const handle = await screen.findByRole("button", { name: /^Reorder Order pipeline/ });
    jest.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (
      this: Element,
    ) {
      const i = Number(this.closest("[data-card-index]")?.getAttribute("data-card-index") ?? 0);
      const top = i * 100;
      return {
        x: 0,
        y: top,
        top,
        left: 0,
        right: 300,
        bottom: top + 90,
        width: 300,
        height: 90,
        toJSON() {},
      } as DOMRect;
    });
    handle.focus();
    await press(handle, "Space");
    expect(live()).toMatch(/Picked up/);
    await press(handle, "ArrowDown");
    expect(live()).toMatch(/Moved to position 3 of/);
    await press(handle, "ArrowUp");
    expect(live()).toMatch(/Moved to position 2 of/);
  });

  it("after Keep mine, focus goes to Done as soon as it can take it (not body)", async () => {
    mockPut.mockRejectedValueOnce({
      response: { status: 409, data: { code: "LAYOUT_VERSION_CONFLICT" } },
    });
    mockPut.mockRejectedValueOnce({ response: { status: 500, data: {} } });
    renderWithProviders(<DashboardPage />);
    const bar = await openEditor();
    fireEvent.click(await screen.findByRole("button", { name: "Hide Low stock" }));
    fireEvent.click(within(bar).getByRole("button", { name: "Done" }));
    fireEvent.click(await screen.findByRole("button", { name: "Keep mine" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole("button", { name: "Done" })),
    );
  });

  const conflictThen = async (button: string) => {
    renderWithProviders(<DashboardPage />);
    const bar = await openEditor();
    fireEvent.click(await screen.findByRole("button", { name: "Hide Low stock" }));
    fireEvent.click(within(bar).getByRole("button", { name: "Done" }));
    fireEvent.click(await screen.findByRole("button", { name: button }));
    await waitFor(() => expect(screen.queryByRole("toolbar")).toBeNull());
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await openEditor();
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole("button", { name: "Add widget" })),
    );
  };

  it("after 'Use the other one', the next Edit focuses Add widget, not Done", async () => {
    mockPut.mockRejectedValueOnce({
      response: { status: 409, data: { code: "LAYOUT_VERSION_CONFLICT" } },
    });
    await conflictThen("Use the other one");
  });

  it("after a Keep mine that saves at once, the next Edit focuses Add widget, not Done", async () => {
    mockPut.mockRejectedValueOnce({
      response: { status: 409, data: { code: "LAYOUT_VERSION_CONFLICT" } },
    });
    await conflictThen("Keep mine");
  });

  describe("keyboard walker round", () => {
    const edge = () => document.getElementById("grid-edge-live")?.textContent ?? "";
    const rectsMock = () =>
      jest.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (
        this: Element,
      ) {
        const i = Number(this.closest("[data-card-index]")?.getAttribute("data-card-index") ?? 0);
        const top = i * 100;
        return {
          x: 0,
          y: top,
          top,
          left: 0,
          right: 300,
          bottom: top + 90,
          width: 300,
          height: 90,
          toJSON() {},
        } as DOMRect;
      });
    const handles = () => screen.getAllByRole("button", { name: /^Reorder / });

    it("mid-list Up announces only the final slot, never a wrong-direction one", async () => {
      renderWithProviders(<DashboardPage />);
      await openEditor();
      await screen.findAllByRole("button", { name: /^Reorder / });
      rectsMock();
      const said: string[] = [];
      const region = document.querySelector("[id^='DndLiveRegion']") as Element;
      new MutationObserver(() => said.push(region.textContent ?? "")).observe(region, {
        childList: true,
        characterData: true,
        subtree: true,
      });
      const h = handles()[4];
      const of = handles().length;
      h.focus();
      await press(h, "Space");
      said.length = 0;
      await press(h, "ArrowUp");
      expect(said.filter((s) => /Moved to position/.test(s))).toEqual([
        `Moved to position 4 of ${of}`,
      ]);
    });

    it("an arrow at an edge says 'Already first' or 'Already last'", async () => {
      renderWithProviders(<DashboardPage />);
      await openEditor();
      await screen.findAllByRole("button", { name: /^Reorder / });
      rectsMock();
      const first = handles()[0];
      first.focus();
      await press(first, "Space");
      await press(first, "ArrowUp");
      expect(edge()).toMatch(/^Already first/);
      await press(first, "Escape");
      const last = handles()[handles().length - 1];
      last.focus();
      await press(last, "Space");
      await press(last, "ArrowDown");
      expect(edge()).toMatch(/^Already last/);
    });

    it("a second arrow at the same edge is announced again (Left, Right, Up and Down all count)", async () => {
      renderWithProviders(<DashboardPage />);
      await openEditor();
      await screen.findAllByRole("button", { name: /^Reorder / });
      rectsMock();
      const first = handles()[0];
      first.focus();
      await press(first, "Space");
      await press(first, "ArrowLeft");
      expect(edge()).toMatch(/^Already first/);
      for (const code of ["ArrowUp", "ArrowLeft"]) {
        const region = document.getElementById("grid-edge-live") as Element;
        let changes = 0;
        const seen = new MutationObserver(() => changes++);
        seen.observe(region, { childList: true, characterData: true, subtree: true });
        await press(first, code);
        seen.disconnect();
        expect(changes).toBeGreaterThan(0);
        expect(edge()).toMatch(/^Already first/);
      }
    });

    it("Hide moves focus to the next card's Hide, else the previous, else Add widget", async () => {
      renderWithProviders(<DashboardPage />);
      await openEditor();
      const hides = () => screen.getAllByRole("button", { name: /^Hide / });
      const titles = () => hides().map((b) => b.getAttribute("aria-label"));
      const before = titles();
      fireEvent.click(hides()[1]);
      await waitFor(() => expect(document.activeElement).toBe(hides()[1]));
      expect(titles()).not.toContain(before[1]);
      expect(document.activeElement?.getAttribute("aria-label")).toBe(before[2]);
      fireEvent.click(hides()[hides().length - 1]);
      await waitFor(() => expect(document.activeElement).toBe(hides()[hides().length - 1]));
      while (screen.queryAllByRole("button", { name: /^Hide / }).length) {
        fireEvent.click(hides()[0]);
      }
      await waitFor(() =>
        expect(document.activeElement).toBe(screen.getByRole("button", { name: "Add widget" })),
      );
    });

    it("the 409 prompt opens on Keep mine, not the close X", async () => {
      mockPut.mockRejectedValueOnce({
        response: { status: 409, data: { code: "LAYOUT_VERSION_CONFLICT" } },
      });
      renderWithProviders(<DashboardPage />);
      const bar = await openEditor();
      fireEvent.click(await screen.findByRole("button", { name: "Hide Low stock" }));
      fireEvent.click(within(bar).getByRole("button", { name: "Done" }));
      const keep = await screen.findByRole("button", { name: "Keep mine" });
      await waitFor(() => expect(document.activeElement).toBe(keep));
    });

    it("while a Keep mine save is pending, focus is parked on the bar, not body", async () => {
      mockPut.mockRejectedValueOnce({
        response: { status: 409, data: { code: "LAYOUT_VERSION_CONFLICT" } },
      });
      mockPut.mockImplementation(() => new Promise(() => {}));
      renderWithProviders(<DashboardPage />);
      const bar = await openEditor();
      fireEvent.click(await screen.findByRole("button", { name: "Hide Low stock" }));
      fireEvent.click(within(bar).getByRole("button", { name: "Done" }));
      fireEvent.click(await screen.findByRole("button", { name: "Keep mine" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      await waitFor(() => expect(document.activeElement).toBe(bar));
    });
  });
});

describe("edit mode: role defaults (W-1497 PR-D)", () => {
  const OPS = "/layouts/dashboard/roles/builtin:OPERATOR";
  const roleRow = {
    scopeId: "builtin:OPERATOR",
    doc: { widgets: ["stat-cards", "pipeline"], hidden: ["low-stock"] },
    version: 2,
    updatedAt: "2026-12-01T12:00:00.000Z",
    changedBySupportAt: null,
  };
  const operatorView = (user: unknown, role: unknown) => ({
    data: { surface: "DASHBOARD", source: "USER", roleScopeId: "builtin:OPERATOR", user, role },
  });
  const asAdmin = (own: unknown = null) => {
    authUser = { id: "adm1", role: "TENANT_ADMIN", tenantSlug: "acme", tenantId: "t1" };
    mockGet.mockImplementation((url: string) =>
      Promise.resolve(
        url === "/layouts/dashboard"
          ? {
              data: {
                surface: "DASHBOARD",
                source: own ? "USER" : "BUILT_IN",
                roleScopeId: "builtin:TENANT_ADMIN",
                user: own,
                role: null,
              },
            }
          : url === OPS
            ? { data: { roleScopeId: "builtin:OPERATOR", role: roleRow, personalCount: 2 } }
            : { data: {} },
      ),
    );
  };
  const editFor = () => screen.findByRole("combobox", { name: "Edit for" });

  it("admin adds Low stock to the Operators default -> a personalised operator sees it in place; one who hid it does not", async () => {
    asAdmin();
    mockPut.mockImplementation((_url: string, body: { doc: unknown }) =>
      Promise.resolve({ data: { ...roleRow, doc: body.doc, version: 3 } }),
    );
    const admin = renderWithProviders(<DashboardPage />);
    const bar = await openEditor();
    fireEvent.change(await editFor(), { target: { value: "builtin:OPERATOR" } });
    expect(
      await within(bar).findByText(
        /2 people use their own layout\. They keep it until they reset\./,
      ),
    ).toBeTruthy();
    expect(within(bar).getByRole("button", { name: "Reset the Operators default" })).toBeTruthy();
    fireEvent.click(within(bar).getByRole("button", { name: "Add widget" }));
    fireEvent.click(await screen.findByRole("button", { name: "Add Low stock" }));
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape", code: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    fireEvent.click(within(bar).getByRole("button", { name: "Done" }));
    await waitFor(() => expect(mockPut).toHaveBeenCalledTimes(1));
    const [url, sent] = mockPut.mock.calls[0] as [
      string,
      { doc: unknown; expectedVersion: number },
    ];
    expect(url).toBe(OPS);
    const doc = sent.doc as { widgets: string[]; hidden: string[] };
    expect(sent.expectedVersion).toBe(2);
    expect(doc.widgets.at(-1)).toBe("low-stock");
    expect(doc.hidden).toEqual([]);
    admin.unmount();

    // the saved default as an operator reads it: one kept their own list, one hid Low stock
    authUser = { id: "u1", role: "OPERATOR", tenantSlug: "acme", tenantId: "t1" };
    const savedRole = { ...roleRow, doc: sent.doc, version: 3 };
    const mine = { ...row(), doc: { widgets: ["pipeline", "stat-cards"], hidden: [] } };
    mockGet.mockImplementation(() => Promise.resolve(operatorView(mine, savedRole)));
    const kept = renderWithProviders(<DashboardPage />);
    expect(await screen.findByRole("heading", { name: "Low stock" })).toBeTruthy();
    kept.unmount();
    window.localStorage.clear();
    const hid = { ...mine, doc: { widgets: ["pipeline", "stat-cards"], hidden: ["low-stock"] } };
    mockGet.mockImplementation(() => Promise.resolve(operatorView(hid, savedRole)));
    renderWithProviders(<DashboardPage />);
    await screen.findByRole("button", { name: "Edit dashboard" });
    expect(screen.queryByRole("heading", { name: "Low stock" })).toBeNull();
  });

  it("Edit for is aria-disabled, with its reason, while the Me draft is dirty", async () => {
    asAdmin();
    renderWithProviders(<DashboardPage />);
    const bar = await openEditor();
    const select = await editFor();
    expect(select.getAttribute("aria-disabled")).toBeNull();
    fireEvent.click(await screen.findByRole("button", { name: "Hide Low stock" }));
    expect(select.getAttribute("aria-disabled")).toBe("true");
    const reason = select.getAttribute("aria-describedby");
    expect(document.getElementById(reason ?? "none")?.textContent).toMatch(/Done or Cancel/);
    fireEvent.change(select, { target: { value: "builtin:OPERATOR" } });
    expect(mockGet).not.toHaveBeenCalledWith(OPS);
    expect(within(bar).getByRole("button", { name: "Done" })).toBeTruthy();
  });

  // a role read the test releases by hand, so the "loading" moment can be looked at
  const holdRoleRead = () => {
    let release = () => {};
    const gate = new Promise<void>((r) => (release = r));
    const base = mockGet.getMockImplementation() as (url: string) => Promise<unknown>;
    mockGet.mockImplementation((url: string) =>
      url === OPS ? gate.then(() => base(url)) : base(url),
    );
    return () => act(async () => release());
  };
  const rolePuts = () => mockPut.mock.calls.filter(([u]) => String(u).includes("/roles/"));
  // a matchMedia the test can fire: the 1024 px query starts wide, `resize(false)` is a tablet rotating to portrait
  const resizable = () => {
    const fns: Array<(e: { matches: boolean }) => void> = [];
    window.matchMedia = jest.fn().mockImplementation((query: string) => ({
      matches: query.includes("min-width: 1024px"),
      media: query,
      addEventListener: (_t: string, cb: (e: { matches: boolean }) => void) => fns.push(cb),
      removeEventListener: jest.fn(),
    })) as never;
    return (wide: boolean) => act(() => fns.forEach((cb) => cb({ matches: wide })));
  };

  it("resize below 1024 while editing Operators never PUTs /roles/ (a dirty role draft is kept, not saved)", async () => {
    asAdmin();
    const resize = resizable();
    renderWithProviders(<DashboardPage />);
    await openEditor();
    fireEvent.change(await editFor(), { target: { value: "builtin:OPERATOR" } });
    fireEvent.click(await screen.findByRole("button", { name: "Hide Key figures" }));
    resize(false);
    // the Me layout is what the page draws now: Low stock is in it, and not in the Operators draft
    expect(await screen.findByRole("heading", { name: "Low stock" })).toBeTruthy();
    for (const done of screen.queryAllByRole("button", { name: "Done" })) fireEvent.click(done);
    expect(rolePuts()).toHaveLength(0);
    expect(screen.getByText(/finish .*wider/i)).toBeTruthy();
    // the editor's controls unmounted: focus moves to the kept message, never left on body
    expect(document.activeElement).toBe(
      screen.getByText(/finish .*wider/i).closest('[role="status"]'),
    );
    const done = screen.getAllByRole("button", { name: "Done" })[0] as HTMLElement;
    expect(done.getAttribute("aria-disabled")).toBe("true");
    expect(document.getElementById(done.getAttribute("aria-describedby") ?? "none")).toBeTruthy();
    // wide again: the kept draft is still there, still the Operators one
    resize(true);
    const select = await editFor();
    expect((select as HTMLSelectElement).value).toBe("builtin:OPERATOR");
    expect(select.getAttribute("aria-disabled")).toBe("true");
    expect(mockPut).not.toHaveBeenCalled();
  });

  it("resize below 1024 with a clean Operators draft ends role mode: the phone sheet's Done only PUTs /me", async () => {
    asAdmin();
    const resize = resizable();
    renderWithProviders(<DashboardPage />);
    await openEditor();
    fireEvent.change(await editFor(), { target: { value: "builtin:OPERATOR" } });
    await screen.findByRole("button", { name: "Reset the Operators default" });
    resize(false);
    const sheet = await screen.findByRole("dialog", { name: "Edit dashboard" });
    fireEvent.click(await within(sheet).findByRole("switch", { name: "Show Low stock" }));
    fireEvent.click(within(sheet).getByRole("button", { name: "Done" }));
    await waitFor(() => expect(mockPut).toHaveBeenCalledTimes(1));
    expect(mockPut.mock.calls[0]?.[0]).toBe("/layouts/dashboard/me");
    expect(rolePuts()).toHaveLength(0);
  });

  it("Edit for keeps showing the chosen role while its default loads", async () => {
    asAdmin();
    const release = holdRoleRead();
    renderWithProviders(<DashboardPage />);
    await openEditor();
    const select = (await editFor()) as HTMLSelectElement;
    fireEvent.change(select, { target: { value: "builtin:OPERATOR" } });
    expect(select.value).toBe("builtin:OPERATOR");
    expect(select.getAttribute("aria-busy")).toBe("true");
    await release();
    await screen.findByRole("button", { name: "Reset the Operators default" });
    expect(select.value).toBe("builtin:OPERATOR");
    expect(select.getAttribute("aria-busy")).toBeNull();
  });

  it("while the role default loads the canvas controls are disabled, so a Hide pressed then is never lost", async () => {
    asAdmin();
    const release = holdRoleRead();
    renderWithProviders(<DashboardPage />);
    const bar = await openEditor();
    fireEvent.change(await editFor(), { target: { value: "builtin:OPERATOR" } });
    const controls = () => [
      screen.getByRole("button", { name: "Hide Low stock" }),
      screen.getAllByRole("button", { name: /^Move .* (earlier|later)$/ })[1] as HTMLElement,
      within(bar).getByRole("button", { name: "Add widget" }),
    ];
    for (const c of controls()) expect((c as HTMLButtonElement).disabled).toBe(true);
    await release();
    await screen.findByRole("button", { name: "Reset the Operators default" });
    for (const c of [
      within(bar).getByRole("button", { name: "Add widget" }),
      screen.getAllByRole("button", { name: /^Hide / })[0] as HTMLElement,
    ]) {
      expect((c as HTMLButtonElement).disabled).toBe(false);
    }
  });

  it("the personal-count line is a polite status region", async () => {
    asAdmin();
    renderWithProviders(<DashboardPage />);
    const bar = await openEditor();
    fireEvent.change(await editFor(), { target: { value: "builtin:OPERATOR" } });
    const line = await within(bar).findByText(/2 people use their own layout/);
    expect(line.closest('[role="status"]')).not.toBeNull();
  });

  it("Undo on a Me toast writes to /me even after Edit for is switched to Operators", async () => {
    asAdmin(
      row({ scopeId: "adm1", doc: { widgets: ["stat-cards", "pipeline"], hidden: ["low-stock"] } }),
    );
    renderWithProviders(<DashboardPage />);
    const bar = await openEditor();
    fireEvent.click(within(bar).getByRole("button", { name: "Reset" }));
    fireEvent.click(within(bar).getByRole("button", { name: "Done" }));
    await screen.findByText("Dashboard saved");
    await waitFor(() => expect(mockPut).toHaveBeenCalledTimes(1));
    await openEditor();
    fireEvent.change(await editFor(), { target: { value: "builtin:OPERATOR" } });
    await screen.findByRole("button", { name: "Reset the Operators default" });
    const undos = screen.getAllByRole("button", { name: "Undo" });
    fireEvent.click(undos[undos.length - 1] as HTMLElement);
    await waitFor(() => expect(mockPut).toHaveBeenCalledTimes(2));
    expect(mockPut.mock.calls.map(([u]) => u)).toEqual([
      "/layouts/dashboard/me",
      "/layouts/dashboard/me",
    ]);
  });

  it("an operator has no Edit for", async () => {
    renderWithProviders(<DashboardPage />);
    await openEditor();
    expect(screen.queryByRole("combobox", { name: "Edit for" })).toBeNull();
  });
});
