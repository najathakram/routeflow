import * as React from "react";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import type { NavLayout } from "@routeflow/types";
import { renderWithProviders } from "@/test-utils/render";
import { RecordKitProvider } from "@/components/record-kit/record-leave-guard";
import { apiClient } from "@/lib/api-client";
import type { OperatorNavContext } from "../../_components/build-operator-nav";
import { OperatorNavContextProvider } from "../../_components/operator-nav-context";
import { SidebarEditor } from "./SidebarEditor";

/**
 * W-1502 PR1: an unsaved menu arrangement (a pinned, moved or hidden row, a preset). With the record kit mounted (the
 * real hook and provider, as in the app), a dirty editor asks "Discard your changes?" before a link or a tab close
 * takes the admin away; a clean editor, an undone change, a saved change and a discarded change ask nothing.
 */
const appRouter = {
  push: jest.fn(),
  replace: jest.fn(),
  refresh: jest.fn(),
  back: jest.fn(),
  forward: jest.fn(),
  prefetch: jest.fn(),
};
jest.mock("@/lib/api-client", () => ({ apiClient: { get: jest.fn(), patch: jest.fn() } }));
const get = apiClient.get as jest.Mock;
const patch = apiClient.patch as jest.Mock;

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
const saved: NavLayout = { pinned: [], order: [], hidden: [] };

async function openClean() {
  renderWithProviders(
    <AppRouterContext.Provider value={appRouter as never}>
      <RecordKitProvider>
        <OperatorNavContextProvider value={ctx}>
          <SidebarEditor />
        </OperatorNavContextProvider>
        {/* eslint-disable-next-line @next/next/no-html-link-for-pages -- any <a> must be caught, as in the app's side menu */}
        <a href="/customers">Customers page</a>
      </RecordKitProvider>
    </AppRouterContext.Provider>,
  );
  await screen.findByRole("button", { name: "Pin Invoices" });
}

const prompt = () => screen.queryByText("Discard your changes?");
/** A plain left click on the outside link; returns whether the guard stopped it. */
function clickLink() {
  const click = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 });
  // jsdom would try a full page load for an unstopped link; this listener runs after the guard and stops that
  const stopNav = (e: Event) => e.preventDefault();
  document.addEventListener("click", stopNav);
  act(() => {
    screen.getByRole("link", { name: "Customers page" }).dispatchEvent(click);
  });
  document.removeEventListener("click", stopNav);
  return click.defaultPrevented && prompt() !== null;
}
function closeTab() {
  const unload = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(unload);
  return unload.defaultPrevented;
}

beforeEach(() => {
  jest.clearAllMocks();
  get.mockResolvedValue({ data: { navLayout: saved } });
  patch.mockImplementation((_url: string, body: NavLayout) => {
    get.mockResolvedValue({ data: { navLayout: body } });
    return Promise.resolve({ data: body });
  });
});

describe("SidebarEditor — leave guard", () => {
  it("a clean editor asks nothing for a link or a tab close", async () => {
    await openClean();
    expect(clickLink()).toBe(false);
    expect(prompt()).toBeNull();
    expect(closeTab()).toBe(false);
  });

  it("a pinned row asks before a link and before a tab close; Keep editing keeps the change", async () => {
    await openClean();
    fireEvent.click(screen.getByRole("button", { name: "Pin Invoices" }));
    expect(closeTab()).toBe(true);
    expect(clickLink()).toBe(true);
    expect(await screen.findByText("Discard your changes?")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Keep editing" }));
    expect(screen.getByRole("button", { name: "Pin Invoices" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(appRouter.push).not.toHaveBeenCalled();
  });

  it("Discard in the question follows the link through the router", async () => {
    await openClean();
    fireEvent.click(screen.getByRole("button", { name: "Pin Invoices" }));
    expect(clickLink()).toBe(true);
    await userEvent.click(await screen.findByRole("button", { name: "Discard" }));
    await waitFor(() => expect(appRouter.push).toHaveBeenCalledWith("/customers"));
  });

  it("a change undone is clean again", async () => {
    await openClean();
    fireEvent.click(screen.getByRole("button", { name: "Pin Invoices" }));
    fireEvent.click(screen.getByRole("button", { name: "Pin Invoices" }));
    expect(closeTab()).toBe(false);
    expect(clickLink()).toBe(false);
    expect(prompt()).toBeNull();
  });

  it("Save leaves a clean editor: no prompt after", async () => {
    await openClean();
    fireEvent.click(screen.getByRole("button", { name: "Pin Invoices" }));
    expect(closeTab()).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(patch).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(closeTab()).toBe(false));
    expect(clickLink()).toBe(false);
    expect(prompt()).toBeNull();
  });

  it("Discard changes drops the draft and the editor asks nothing", async () => {
    await openClean();
    fireEvent.click(screen.getByRole("button", { name: "Pin Invoices" }));
    fireEvent.click(screen.getByRole("button", { name: "Discard changes" }));
    expect(screen.getByRole("button", { name: "Pin Invoices" })).toBeInTheDocument();
    expect(closeTab()).toBe(false);
    expect(clickLink()).toBe(false);
    expect(prompt()).toBeNull();
  });
});
