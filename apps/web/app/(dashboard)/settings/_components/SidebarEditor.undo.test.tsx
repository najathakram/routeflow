import * as React from "react";
import { fireEvent, screen, waitFor } from "@testing-library/react";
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

/** IF-7a 7a-2: the editor mounts "Undo last change"; after it lands there is nothing unsaved and it offers no second step. */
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
const earlier: NavLayout = { pinned: ["/invoices"], order: [], hidden: [] };
const offer = {
  previous: earlier,
  undoOf: "row-2",
  savedBy: "Pat",
  savedAt: "2026-12-07T15:04:00Z",
};
const nothing = { previous: null, undoOf: null, savedBy: null, savedAt: null };

let saved: NavLayout;
let previousAnswer: typeof offer | typeof nothing;
beforeEach(() => {
  get.mockReset();
  patch.mockReset();
  saved = empty;
  previousAnswer = offer;
  get.mockImplementation((url: string) =>
    Promise.resolve({
      data: url === "/settings/nav-layout/previous" ? previousAnswer : { navLayout: saved },
    }),
  );
  patch.mockImplementation((_u: string, body: NavLayout & { undoOf?: string }) => {
    const { undoOf, ...layout } = body;
    saved = layout;
    if (undoOf) previousAnswer = nothing; // the server offers no undo after an undo
    return Promise.resolve({ data: layout });
  });
});

const renderEditor = () =>
  renderWithProviders(
    <OperatorNavContextProvider value={ctx}>
      <SidebarEditor />
    </OperatorNavContextProvider>,
  );

describe("SidebarEditor with Undo last change", () => {
  it("pin, unpin, then Undo leaves no unsaved state and no second undo", async () => {
    renderEditor();
    const undo = await screen.findByRole("button", { name: "Undo last change" });
    await waitFor(() => expect(undo).toBeEnabled());
    fireEvent.click(await screen.findByRole("button", { name: "Pin Customers" }));
    fireEvent.click(screen.getByRole("button", { name: "Pin Customers" })); // toggles it off again
    expect(undo).toBeEnabled(); // a clean, non-null draft is not a change
    fireEvent.click(undo);
    await waitFor(() =>
      expect(patch).toHaveBeenCalledWith("/settings/nav-layout", { ...earlier, undoOf: "row-2" }),
    );
    await waitFor(() => expect(screen.getByText("Nothing to undo")).toBeVisible());
    expect(screen.queryByRole("button", { name: "Discard changes" })).toBeNull();
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Undo last change" })).toBeDisabled();
  });

  it("an unsaved move turns Undo off with the reason; discarding turns it back on", async () => {
    renderEditor();
    const undo = await screen.findByRole("button", { name: "Undo last change" });
    await waitFor(() => expect(undo).toBeEnabled());
    fireEvent.click(await screen.findByRole("button", { name: "Move Customers up" }));
    expect(undo).toBeDisabled();
    expect(screen.getByText("Save or discard your changes first.")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Discard changes" }));
    await waitFor(() => expect(undo).toBeEnabled());
  });

  it("while the undo is pending the rows, presets, Reset and Undo are locked", async () => {
    renderEditor();
    const undo = await screen.findByRole("button", { name: "Undo last change" });
    await waitFor(() => expect(undo).toBeEnabled());
    let release!: () => void;
    patch.mockImplementation(
      (_u: string, body: NavLayout) =>
        new Promise((res) => {
          release = () => res({ data: body });
        }),
    );
    fireEvent.click(undo);
    await waitFor(() => expect(patch).toHaveBeenCalledTimes(1));
    expect(screen.getByRole("radio", { name: /Sales first/ })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Reset to default" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Undo last change" })).toBeDisabled();
    release();
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Undo last change" })).toBeDisabled(),
    );
  });
});
