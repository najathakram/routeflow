import * as React from "react";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import type { NavLayout } from "@routeflow/types";
import { renderWithProviders } from "@/test-utils/render";
import { apiClient } from "@/lib/api-client";
import { useInterfaceSetup } from "@/lib/api/interface-preset";
import type { OperatorNavContext } from "../../_components/build-operator-nav";
import { OperatorNavContextProvider } from "../../_components/operator-nav-context";
import { InterfacePresetSheet } from "./InterfacePresetSheet";

jest.mock("@/lib/api-client", () => ({
  apiClient: { get: jest.fn(), patch: jest.fn(), put: jest.fn() },
}));
const get = apiClient.get as jest.Mock;
const patch = apiClient.patch as jest.Mock;
const put = apiClient.put as jest.Mock;

/** W-1501 P3: the screen setup sheet. Tenants and people here are placeholders. */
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
const empty: NavLayout = { pinned: [], order: [], hidden: [] };
const conflict = (code: string) => ({ response: { status: 409, data: { code } } });

let saved: NavLayout;
let roleRows: Record<string, { version: number; doc: unknown } | null>;
let navFails: unknown[];
let previousFails = false;
let replaced: NavLayout; // the menu the latest save replaced, as the server's undo offer says
beforeEach(() => {
  replaced = empty;
  get.mockReset();
  patch.mockReset();
  put.mockReset();
  previousFails = false;
  saved = empty;
  roleRows = { "builtin:TENANT_ADMIN": null, "builtin:OPERATOR": null };
  navFails = [];
  get.mockImplementation((url: string) => {
    if (url === "/settings/nav-layout/previous") {
      if (previousFails) return Promise.reject(new Error("down"));
      return Promise.resolve({
        data: {
          previous: replaced,
          undoOf: "row-9",
          savedBy: "Pat",
          savedAt: "2026-12-17T10:00:00Z",
        },
      });
    }
    const role = /\/layouts\/dashboard\/roles\/(.+)$/.exec(url)?.[1];
    if (role) {
      const row = roleRows[role];
      return Promise.resolve({
        data: { roleScopeId: role, role: row ? { ...row, scopeId: role } : null, personalCount: 0 },
      });
    }
    return Promise.resolve({ data: { navLayout: saved } });
  });
  put.mockImplementation((url: string, body: { doc: unknown; expectedVersion: number }) => {
    const role = /roles\/(.+)$/.exec(url)![1];
    const row = { version: body.expectedVersion + 1, doc: body.doc ?? { reset: true } };
    roleRows[role] = row;
    return Promise.resolve({ data: { scopeId: role, ...row } });
  });
  patch.mockImplementation((_u: string, body: NavLayout & { undoOf?: string }) => {
    const fail = navFails.shift();
    if (fail) return Promise.reject(fail);
    const { undoOf, expected, ...layout } = body as NavLayout & {
      undoOf?: string;
      expected?: NavLayout;
    };
    void undoOf;
    void expected;
    replaced = saved;
    saved = layout;
    return Promise.resolve({ data: layout });
  });
});

function Harness() {
  const setup = useInterfaceSetup();
  return <InterfacePresetSheet open onClose={() => {}} setup={setup} suggested="delivery-first" />;
}
const renderSheet = (over: Partial<OperatorNavContext> = {}) =>
  renderWithProviders(
    <OperatorNavContextProvider value={{ ...ctx, ...over }}>
      <Harness />
    </OperatorNavContextProvider>,
  );
const settingsReads = () => get.mock.calls.filter(([u]) => u === "/settings").length;

describe("InterfacePresetSheet", () => {
  it("dashboard saved, menu 409: says which half applied and Try again re-plans from a fresh read", async () => {
    navFails = [conflict("NAV_LAYOUT_CHANGED")];
    renderSheet();
    fireEvent.click(await screen.findByRole("button", { name: "Use this setup" }));
    expect(
      await screen.findByText(
        /Menu not changed: someone changed it, so we reloaded it\. Dashboard set\. Try again\./,
      ),
    ).toBeTruthy();
    expect(put).toHaveBeenCalledTimes(2);
    const readsBefore = settingsReads();
    saved = { pinned: ["/customers"], order: [], hidden: [] }; // someone saved a menu meanwhile
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText(/Menu set\. Dashboard kept as it is\./)).toBeTruthy();
    expect(settingsReads()).toBeGreaterThan(readsBefore);
    const second = patch.mock.calls[1][1] as NavLayout & { expected: NavLayout };
    expect(second.expected.pinned).toEqual(["/customers"]);
    expect(second.pinned.slice(0, 1)).toEqual(["/customers"]);
    expect(put).toHaveBeenCalledTimes(2); // the rows now saved are kept
    // Undo after the retry reverses both halves: the rows the first try wrote and the menu the second saved
    fireEvent.click(await screen.findByRole("button", { name: "Undo screen setup" }));
    expect(await screen.findByText("Screen setup undone.")).toBeTruthy();
    expect(put.mock.calls.filter(([, b]) => b.doc === null)).toHaveLength(2);
    const undoCall = patch.mock.calls[2][1] as NavLayout & { undoOf?: string };
    expect(undoCall.undoOf).toBe("row-9");
  });

  it("a menu 409 reloads the menu and says so", async () => {
    navFails = [conflict("NAV_LAYOUT_CHANGED")];
    const { queryClient } = renderSheet();
    const spy = jest.spyOn(queryClient, "invalidateQueries");
    fireEvent.click(await screen.findByRole("button", { name: "Use this setup" }));
    expect(await screen.findByText(/someone changed it, so we reloaded it/)).toBeTruthy();
    expect(spy).toHaveBeenCalledWith({ queryKey: ["settings"] });
  });

  it("Undo when the menu history cannot be read says the menu was not put back, never undone", async () => {
    renderSheet();
    fireEvent.click(await screen.findByRole("button", { name: "Use this setup" }));
    const undo = await screen.findByRole("button", { name: "Undo screen setup" });
    previousFails = true;
    fireEvent.click(undo);
    expect(await screen.findByText("Menu couldn't be put back. Dashboard put back.")).toBeTruthy();
    expect(screen.queryByText("Screen setup undone.")).toBeNull();
  });

  it("Undo is offered for the dashboard half alone when the menu did not save", async () => {
    navFails = [new Error("down")];
    renderSheet();
    fireEvent.click(await screen.findByRole("button", { name: "Use this setup" }));
    fireEvent.click(await screen.findByRole("button", { name: "Undo screen setup" }));
    expect(await screen.findByText("Screen setup undone.")).toBeTruthy();
    expect(put.mock.calls.filter(([, b]) => b.doc === null)).toHaveLength(2);
    expect(patch).toHaveBeenCalledTimes(1);
  });

  it("the same setup applied twice: Undo is still offered and goes back to before the first", async () => {
    renderSheet();
    fireEvent.click(await screen.findByRole("button", { name: "Use this setup" }));
    await screen.findByRole("button", { name: "Undo screen setup" });
    fireEvent.click(screen.getByRole("button", { name: "Use this setup" }));
    expect(await screen.findByText("Already set up this way. Nothing changed.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Undo screen setup" }));
    expect(await screen.findByText("Screen setup undone.")).toBeTruthy();
    expect(put.mock.calls.filter(([, b]) => b.doc === null)).toHaveLength(2);
  });

  it("setup A then setup B, then Undo: back to before A for both halves", async () => {
    renderSheet();
    fireEvent.click(await screen.findByRole("button", { name: "Use this setup" }));
    await screen.findByRole("button", { name: "Undo screen setup" });
    fireEvent.click(screen.getByRole("radio", { name: "Stock and purchasing first" }));
    expect(screen.queryByText(/Menu set\./)).toBeNull(); // picking another card clears the old line
    fireEvent.click(screen.getByRole("button", { name: "Use this setup" }));
    await waitFor(() => expect(patch).toHaveBeenCalledTimes(2));
    await screen.findByText(/Menu set\./);
    fireEvent.click(screen.getByRole("button", { name: "Undo screen setup" }));
    expect(await screen.findByText("Screen setup undone.")).toBeTruthy();
    const back = patch.mock.calls[2][1] as NavLayout & { undoOf?: string; expected: NavLayout };
    expect(back.undoOf).toBeUndefined();
    expect(back.pinned).toEqual([]);
    expect(back.order).toEqual([]);
    expect(back.expected.order).toEqual((patch.mock.calls[1][1] as NavLayout).order);
    expect(put.mock.calls.filter(([, b]) => b.doc === null)).toHaveLength(2);
  });

  it("setup A, someone else's save, setup B, then Undo puts back their menu, not the one before A", async () => {
    renderSheet();
    fireEvent.click(await screen.findByRole("button", { name: "Use this setup" }));
    await screen.findByRole("button", { name: "Undo screen setup" });
    const theirs: NavLayout = { ...saved, pinned: ["/customers", ...saved.pinned].slice(0, 5) };
    saved = theirs; // another admin saves a menu
    fireEvent.click(screen.getByRole("radio", { name: "Stock and purchasing first" }));
    fireEvent.click(screen.getByRole("button", { name: "Use this setup" }));
    await waitFor(() => expect(patch).toHaveBeenCalledTimes(2));
    await screen.findByText(/Menu set\./);
    fireEvent.click(screen.getByRole("button", { name: "Undo screen setup" }));
    await waitFor(() => expect(patch).toHaveBeenCalledTimes(3));
    const back = patch.mock.calls[2][1] as NavLayout & { undoOf?: string };
    expect(back.pinned).toEqual(theirs.pinned);
    expect(back.order).toEqual(theirs.order);
  });

  it("W-2247 (a): after Undo the Undo button is gone, not left faded", async () => {
    renderSheet();
    fireEvent.click(await screen.findByRole("button", { name: "Use this setup" }));
    fireEvent.click(await screen.findByRole("button", { name: "Undo screen setup" }));
    expect(await screen.findByText("Screen setup undone.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Undo screen setup" })).toBeNull();
  });

  it("W-2247 (b): each opening starts on the suggested setup, not the last one picked", async () => {
    function Toggle() {
      const setup = useInterfaceSetup();
      const [open, setOpen] = React.useState(true);
      return (
        <>
          <button onClick={() => setOpen((o) => !o)}>toggle</button>
          <InterfacePresetSheet
            open={open}
            onClose={() => setOpen(false)}
            setup={setup}
            suggested="delivery-first"
          />
        </>
      );
    }
    renderWithProviders(
      <OperatorNavContextProvider value={ctx}>
        <Toggle />
      </OperatorNavContextProvider>,
    );
    fireEvent.click(await screen.findByRole("radio", { name: "Invoices first" }));
    expect(
      (screen.getByRole("radio", { name: "Invoices first" }) as HTMLInputElement).checked,
    ).toBe(true);
    fireEvent.click(screen.getAllByRole("button", { name: "Close" })[0]);
    await waitFor(() => expect(screen.queryByRole("radiogroup")).toBeNull());
    fireEvent.click(screen.getByText("toggle"));
    const delivery = (await screen.findByRole("radio", {
      name: "Delivery first",
    })) as HTMLInputElement;
    expect(delivery.checked).toBe(true);
  });

  it("W-2247 (c): the Invoices preview says Unpaid invoices by age, not AR aging", async () => {
    renderSheet();
    fireEvent.click(await screen.findByRole("radio", { name: "Invoices first" }));
    expect(await screen.findByText("Unpaid invoices by age")).toBeTruthy();
    expect(screen.queryByText("AR aging")).toBeNull();
  });

  it("focus rests on the result line after a save", async () => {
    renderSheet();
    fireEvent.click(await screen.findByRole("button", { name: "Use this setup" }));
    const line = await screen.findByRole("status");
    await waitFor(() => expect(document.activeElement).toBe(line));
  });

  it("Undo screen setup resets the role rows it created at their versions and sends the menu undoOf", async () => {
    renderSheet();
    fireEvent.click(await screen.findByRole("button", { name: "Use this setup" }));
    fireEvent.click(await screen.findByRole("button", { name: "Undo screen setup" }));
    expect(await screen.findByText("Screen setup undone.")).toBeTruthy();
    const resets = put.mock.calls.filter(([, b]) => b.doc === null);
    expect(resets.map(([u]) => u).sort()).toEqual([
      "/layouts/dashboard/roles/builtin:OPERATOR",
      "/layouts/dashboard/roles/builtin:TENANT_ADMIN",
    ]);
    expect(resets.every(([, b]) => b.expectedVersion === 1)).toBe(true);
    const undoCall = patch.mock.calls[1][1] as NavLayout & { undoOf?: string };
    expect(undoCall.undoOf).toBe("row-9");
    expect(undoCall.pinned).toEqual([]);
  });

  it("a half that changed since is kept and said so on Undo", async () => {
    renderSheet();
    fireEvent.click(await screen.findByRole("button", { name: "Use this setup" }));
    const undo = await screen.findByRole("button", { name: "Undo screen setup" });
    navFails = [conflict("NAV_LAYOUT_CHANGED")];
    fireEvent.click(undo);
    expect(await screen.findByText(/Menu changed since, kept\./)).toBeTruthy();
  });

  it("preview says nothing is hidden and people on custom roles keep their own dashboard", async () => {
    renderSheet();
    await screen.findByText(/People on custom roles keep their own dashboard\./);
    expect(screen.getByText(/Nothing is hidden\./)).toBeTruthy();
    expect(screen.getByText("Dashboard shows first")).toBeTruthy();
    expect(screen.getByText("Scheduled route runs")).toBeTruthy();
    expect(screen.getByRole("dialog").textContent).not.toMatch(/preset|\bhide\b/i);
    expect(screen.getAllByRole("radio")).toHaveLength(4);
  });

  it("pins a page the business can open", async () => {
    renderSheet();
    expect(await screen.findByText("Pinned at the top")).toBeTruthy();
    expect(screen.getAllByText("Routes").length).toBeGreaterThan(0);
  });

  it("leaves out a page the business cannot open", async () => {
    renderSheet({ routesAccess: false, deliveryAccess: false });
    await waitFor(() => expect(screen.getByRole("radiogroup", { name: "Setup" })).toBeTruthy());
    await screen.findByText("Dashboard shows first");
    expect(screen.queryByText("Routes")).toBeNull();
  });
});
