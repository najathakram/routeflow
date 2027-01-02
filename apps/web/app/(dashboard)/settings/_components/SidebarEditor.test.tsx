import * as React from "react";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import type { NavLayout } from "@routeflow/types";
import { renderWithProviders } from "@/test-utils/render";
import { apiClient } from "@/lib/api-client";
import type { OperatorNavContext } from "../../_components/build-operator-nav";
import { OperatorNavContextProvider } from "../../_components/operator-nav-context";
import { SidebarEditor } from "./SidebarEditor";

jest.mock("@/lib/api-client", () => ({
  apiClient: { get: jest.fn(), patch: jest.fn() },
}));
const get = apiClient.get as jest.Mock;
const patch = apiClient.patch as jest.Mock;

/** W-1499 S2 (item 34 S2): Settings > Sidebar, the editor for the business's menu layout (TENANT_ADMIN). */
const ctx: OperatorNavContext = {
  role: "TENANT_ADMIN",
  canActAsDriver: false,
  routesAccess: true,
  deliveryAccess: true,
  addonsLoading: false,
  hasSalesAgents: false,
  counterEnabled: false,
  regulatedLoading: false,
  regulatedSections: [],
  insightsAccess: false,
  plan: { flags: undefined, resolved: true, failed: false },
  modes: undefined,
};
const layout = (extra: Partial<NavLayout> = {}): NavLayout => ({
  pinned: [],
  order: [],
  hidden: [],
  ...extra,
});

function renderEditor(saved: NavLayout | Error = layout(), over: Partial<OperatorNavContext> = {}) {
  if (saved instanceof Error) get.mockRejectedValue(saved);
  else get.mockResolvedValue({ data: { navLayout: saved } });
  patch.mockImplementation((_url: string, body: NavLayout) => Promise.resolve({ data: body }));
  return renderWithProviders(
    <OperatorNavContextProvider value={{ ...ctx, ...over }}>
      <SidebarEditor />
    </OperatorNavContextProvider>,
  );
}

/** The preview's top-level labels, in order. */
const previewTop = () =>
  within(screen.getByRole("navigation", { name: "Menu preview" }))
    .getAllByTestId("preview-top")
    .map((el) => el.getAttribute("data-label"));

beforeEach(() => {
  get.mockReset();
  patch.mockReset();
});

describe("SidebarEditor", () => {
  it("moving Customers up and saving sends an order with /customers before dispatch", async () => {
    renderEditor();
    fireEvent.click(await screen.findByRole("button", { name: "Move Customers up" }));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(patch).toHaveBeenCalledTimes(1));
    const [url, body] = patch.mock.calls[0];
    expect(url).toBe("/settings/nav-layout");
    expect(body).toEqual({
      pinned: [],
      order: [
        "/dashboard",
        "orders",
        "/customers",
        "dispatch",
        "warehouse",
        "finance",
        "reports",
        "/settings",
      ],
      hidden: [],
    });
  });

  it("the preview shows an unsaved move before Save, and nothing is sent", async () => {
    renderEditor();
    expect(await screen.findByRole("navigation", { name: "Menu preview" })).toBeInTheDocument();
    const before = previewTop();
    expect(before.indexOf("Dispatch")).toBeLessThan(before.indexOf("Customers"));
    fireEvent.click(screen.getByRole("button", { name: "Move Customers up" }));
    const after = previewTop();
    expect(after.indexOf("Customers")).toBeLessThan(after.indexOf("Dispatch"));
    expect(patch).not.toHaveBeenCalled();
  });

  it("with 5 pinned, a sixth pin is disabled with the reason and nothing changes", async () => {
    renderEditor(
      layout({ pinned: ["/orders", "/invoices", "/customers", "/routes", "/products"] }),
    );
    const pinEstimates = await screen.findByRole("button", { name: "Pin Estimates" });
    expect(pinEstimates).toBeDisabled();
    expect(
      screen.getByText("You can pin up to 5 pages. Unpin one to pin another."),
    ).toBeInTheDocument();
    // R-529 item 3: the disabled button's reason is the same full line, never a shorter one
    expect(pinEstimates).toHaveAttribute(
      "title",
      "You can pin up to 5 pages. Unpin one to pin another.",
    );
    fireEvent.click(pinEstimates);
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    expect(patch).not.toHaveBeenCalled();
  });

  it("pinning a page and saving keeps the saved order as it was", async () => {
    renderEditor(layout({ order: ["finance"] }));
    fireEvent.click(await screen.findByRole("button", { name: "Pin Invoices" }));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(patch).toHaveBeenCalledTimes(1));
    expect(patch.mock.calls[0][1]).toEqual({
      pinned: ["/invoices"],
      order: ["finance"],
      hidden: [],
    });
  });

  it("Reset to default then Save sends the empty layout, not the old one", async () => {
    renderEditor(layout({ pinned: ["/invoices"], order: ["finance"], hidden: ["/estimates"] }));
    fireEvent.click(await screen.findByRole("button", { name: "Reset to default" }));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(patch).toHaveBeenCalledTimes(1));
    expect(patch.mock.calls[0][1]).toEqual({ pinned: [], order: [], hidden: [] });
  });

  it("a hidden page stays in the editor with a Show button, and is gone from the preview", async () => {
    renderEditor(layout({ hidden: ["/estimates"] }));
    expect(await screen.findByRole("button", { name: "Show Estimates" })).toBeInTheDocument();
    const preview = screen.getByRole("navigation", { name: "Menu preview" });
    expect(within(preview).queryByText("Estimates")).toBeNull();
    expect(within(preview).getByText("All Orders")).toBeInTheDocument();
  });

  it("Settings has no Hide button, and its empty slot says why", async () => {
    renderEditor();
    expect(await screen.findByRole("button", { name: "Hide Customers" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Hide Settings" })).toBeNull();
    expect(screen.getByTitle("Settings always stays in the menu.")).toBeInTheDocument();
    // SA-C LOW (7302929306): the reason is reachable by a screen reader, never only a title on an aria-hidden span
    const reason = screen.getByText("Settings always stays in the menu.");
    expect(reason.closest("[aria-hidden='true']")).toBeNull();
  });

  it("SA-C: the help line says hiding a page is not access control", async () => {
    renderEditor();
    expect(
      await screen.findByText(
        "Choose the menu order, pin up to 5 pages to the top, and hide pages your team doesn't use. Hiding a page only takes it out of the menu. It doesn't change who can open it.",
      ),
    ).toBeInTheDocument();
  });

  it('SA-C: a save says "Sidebar saved."', async () => {
    renderEditor();
    fireEvent.click(await screen.findByRole("button", { name: "Move Customers up" }));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("Sidebar saved.")).toBeInTheDocument();
  });

  it("while the plan is still loading it shows Loading, not a menu missing its plan-gated pages", async () => {
    get.mockResolvedValue({ data: { navLayout: layout() } });
    renderWithProviders(
      <OperatorNavContextProvider
        value={{ ...ctx, plan: { flags: undefined, resolved: false, failed: false } }}
      >
        <SidebarEditor />
      </OperatorNavContextProvider>,
    );
    // let the saved-layout read settle first, so "Loading" is the plan's, not the read's
    await waitFor(() => expect(get).toHaveBeenCalled());
    await act(() => new Promise((r) => setTimeout(r, 50)));
    expect(screen.getByText("Loading the menu…")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Move Customers up" })).toBeNull();
  });

  it("while a save is in flight the rows are locked, so no edit is lost when it lands", async () => {
    renderEditor();
    fireEvent.click(await screen.findByRole("button", { name: "Move Customers up" }));
    let finish: (v: { data: NavLayout }) => void = () => {};
    patch.mockImplementation(() => new Promise((res) => (finish = res)));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(patch).toHaveBeenCalledTimes(1));
    expect(screen.getByRole("button", { name: "Pin Invoices" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Move Dispatch up" })).toBeDisabled();
    finish({ data: patch.mock.calls[0][1] });
    await waitFor(() => expect(screen.getByRole("button", { name: "Pin Invoices" })).toBeEnabled());
  });

  // ── W-1500 (item 35): the grouping presets ────────────────────────────────────────────────────
  it("choosing Invoices first and saving sends the preset, Finance first and Invoices pinned, keeping the rest", async () => {
    renderEditor(layout({ pinned: ["/orders"], hidden: ["/estimates"] }));
    fireEvent.click(await screen.findByRole("radio", { name: /Invoices first/ }));
    // SA-C: plain words; the stored id stays invoice-led
    expect(
      screen.getByText(
        "Like Sales first, with Finance at the top, Invoices pinned and Statements under Sales.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/Invoice-led/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(patch).toHaveBeenCalledTimes(1));
    expect(patch.mock.calls[0][1]).toEqual({
      preset: "invoice-led",
      pinned: ["/invoices", "/orders"],
      order: ["finance"],
      hidden: ["/estimates"],
    });
  });

  it("the preview regroups as soon as Sales first is chosen, before Save", async () => {
    renderEditor();
    fireEvent.click(await screen.findByRole("radio", { name: /Sales first/ }));
    const top = previewTop();
    expect(top).toEqual(expect.arrayContaining(["Sales", "Purchasing"]));
    expect(top).not.toContain("Orders");
    expect(screen.getByRole("button", { name: "Move Sales up" })).toBeInTheDocument();
    expect(patch).not.toHaveBeenCalled();
  });

  it("a business with no delivery and no counter sees Invoices first marked Suggested; one with delivery does not", async () => {
    get.mockResolvedValue({ data: { navLayout: layout() } });
    const { unmount } = renderWithProviders(
      <OperatorNavContextProvider value={{ ...ctx, routesAccess: false, deliveryAccess: false }}>
        <SidebarEditor />
      </OperatorNavContextProvider>,
    );
    expect(
      await screen.findByRole("radio", { name: /Invoices first.*Suggested/ }),
    ).toBeInTheDocument();
    unmount();
    renderEditor();
    expect(await screen.findByRole("radio", { name: /Invoices first/ })).toBeInTheDocument();
    expect(screen.queryByText("Suggested")).toBeNull();
  });

  it("a failed read shows the error and offers no Save (never overwrite a layout it could not read)", async () => {
    renderEditor(new Error("500"));
    expect(await screen.findByText(/couldn't load the saved menu/i)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
  });

  it("a failed save says so in house copy, never the server's raw message (B986)", async () => {
    renderEditor();
    patch.mockRejectedValue({
      response: { status: 500, data: { message: "internal detail the user must not see" } },
    });
    fireEvent.click(await screen.findByRole("button", { name: "Move Customers up" }));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    // SA-C: one line, no second description line
    const title = await screen.findByText("Couldn't save the sidebar. Try again.");
    // R-529 LOW: the whole toast is that one line, so no description renders at all
    expect(title.parentElement).toHaveTextContent(/^Couldn't save the sidebar\. Try again\.$/);
    expect(screen.queryByText(/internal detail the user must not see/)).toBeNull();
    expect(screen.queryByText(/please try again/i)).toBeNull();
  });
});

describe("W-2923: the menu editor of an Invoices only business", () => {
  const order = [
    "/dashboard",
    "dispatch",
    "orders",
    "/customers",
    "warehouse",
    "finance",
    "reports",
    "/settings",
  ];
  const saved = layout({ pinned: ["/routes"], order, hidden: ["/drivers"] });
  const save = async () => {
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(patch).toHaveBeenCalledTimes(1));
    return patch.mock.calls[0][1];
  };

  it("lists no Dispatch, and a save keeps its place, its pin and its hidden page", async () => {
    renderEditor(saved, { invoicesOnly: true });
    fireEvent.click(await screen.findByRole("button", { name: "Hide Estimates" }));
    expect(previewTop()).not.toContain("Dispatch");
    expect(await save()).toEqual({ ...saved, hidden: ["/drivers", "/estimates"] });
  });

  it("a move there leaves Dispatch where it was", async () => {
    renderEditor(saved, { invoicesOnly: true });
    fireEvent.click(await screen.findByRole("button", { name: "Move Finance up" }));
    const moved = [
      "/dashboard",
      "dispatch",
      "orders",
      "/customers",
      "finance",
      "warehouse",
      "reports",
      "/settings",
    ];
    expect(await save()).toEqual({ ...saved, order: moved });
  });

  it("a first move, with nothing saved yet, still writes Dispatch's place", async () => {
    renderEditor(layout(), { invoicesOnly: true });
    fireEvent.click(await screen.findByRole("button", { name: "Move Customers up" }));
    expect((await save()).order).toEqual([
      "/dashboard",
      "/customers",
      "orders",
      "dispatch",
      "warehouse",
      "finance",
      "reports",
      "/settings",
    ]);
  });
});
