import * as React from "react";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import type { NavLayout } from "@routeflow/types";
import { renderWithProviders } from "@/test-utils/render";
import { apiClient } from "@/lib/api-client";
import { useUpdateNavLayout } from "@/lib/api/nav-layout";
import { UndoLastNavChange } from "./UndoLastNavChange";

jest.mock("@/lib/api-client", () => ({
  apiClient: { get: jest.fn(), patch: jest.fn() },
}));
const get = apiClient.get as jest.Mock;
const patch = apiClient.patch as jest.Mock;

/** IF-7a 7a-2: the "Undo last change" button (TENANT_ADMIN), one step, the server checks it. */
const before: NavLayout = {
  pinned: ["/invoices"],
  order: [],
  hidden: ["/returns"],
  preset: "invoice-led",
};
const offer = {
  previous: before,
  undoOf: "row-2",
  savedBy: "Pat",
  savedAt: "2026-12-07T15:04:00.000Z",
};
const nothing = { previous: null, undoOf: null, savedBy: null, savedAt: null };

const onUndone = jest.fn();
function Harness({ unsaved = false }: { unsaved?: boolean }) {
  const update = useUpdateNavLayout();
  return <UndoLastNavChange update={update} unsaved={unsaved} onUndone={onUndone} />;
}
function renderUndo(answer: unknown | Error, unsaved = false) {
  if (answer instanceof Error) get.mockRejectedValue(answer);
  else get.mockResolvedValue({ data: answer });
  patch.mockImplementation((_u: string, body: NavLayout) => Promise.resolve({ data: body }));
  return renderWithProviders(<Harness unsaved={unsaved} />);
}
const btn = () => screen.getByRole("button", { name: "Undo last change" });

beforeEach(() => {
  get.mockReset();
  patch.mockReset();
  onUndone.mockReset();
});

describe("UndoLastNavChange", () => {
  it("with nothing to undo it says so as visible text and sends nothing", async () => {
    renderUndo(nothing);
    expect(await screen.findByText("Nothing to undo")).toBeInTheDocument();
    expect(btn()).toBeDisabled();
    fireEvent.click(btn());
    expect(patch).not.toHaveBeenCalled();
  });

  it("a failed read says it could not load the history, not that there is nothing to undo", async () => {
    renderUndo(new Error("boom"));
    expect(await screen.findByText("Couldn't load the menu history")).toBeInTheDocument();
    expect(screen.queryByText("Nothing to undo")).toBeNull();
    expect(btn()).toBeDisabled();
  });

  it("names who saved the menu it restores, and a click saves it with the row id as undoOf", async () => {
    renderUndo(offer);
    expect(await screen.findByText(/^Restores the menu saved by Pat at Dec 7, 2026/)).toBeVisible();
    await waitFor(() => expect(btn()).toBeEnabled());
    fireEvent.click(btn());
    await waitFor(() => expect(patch).toHaveBeenCalledTimes(1));
    expect(patch).toHaveBeenCalledWith("/settings/nav-layout", { ...before, undoOf: "row-2" });
    expect(await screen.findByText("Menu restored for everyone in your business.")).toBeVisible();
    expect(onUndone).toHaveBeenCalledTimes(1);
  });

  it("right after an undo lands, before the re-read answers, Undo is already off (a second click cannot send the old row)", async () => {
    renderUndo(offer);
    await waitFor(() => expect(btn()).toBeEnabled());
    get.mockImplementation(() => new Promise(() => {})); // the re-read is still in flight
    fireEvent.click(btn());
    await waitFor(() => expect(patch).toHaveBeenCalledTimes(1));
    expect(await screen.findByText("Nothing to undo")).toBeVisible();
    expect(btn()).toBeDisabled();
    fireEvent.click(btn());
    expect(patch).toHaveBeenCalledTimes(1);
  });

  it("with unsaved changes it is off and says why", async () => {
    renderUndo(offer, true);
    expect(await screen.findByText("Save or discard your changes first.")).toBeVisible();
    expect(btn()).toBeDisabled();
  });

  it("a 409 NAV_LAYOUT_CHANGED shows the fixed reload line, never the server's text, and does not reset the editor", async () => {
    renderUndo(offer);
    patch.mockRejectedValue({
      response: { status: 409, data: { code: "NAV_LAYOUT_CHANGED", message: "server words" } },
    });
    await waitFor(() => expect(btn()).toBeEnabled());
    fireEvent.click(btn());
    expect(
      await screen.findByText(
        "The menu changed since you opened this page. Reload to see the latest.",
      ),
    ).toBeVisible();
    expect(screen.queryByText("server words")).toBeNull();
    expect(onUndone).not.toHaveBeenCalled();
  });

  it("a 409 CONCURRENT_UPDATE (the lock timed out) says someone else is changing the menu, and re-reads the offer", async () => {
    renderUndo(offer);
    patch.mockRejectedValue({
      response: { status: 409, data: { code: "CONCURRENT_UPDATE", message: "server words" } },
    });
    await waitFor(() => expect(btn()).toBeEnabled());
    const reads = get.mock.calls.length;
    fireEvent.click(btn());
    expect(
      await screen.findByText("Someone else is changing the menu. Try again in a moment."),
    ).toBeVisible();
    expect(screen.queryByText("server words")).toBeNull();
    expect(onUndone).not.toHaveBeenCalled();
    await waitFor(() => expect(get.mock.calls.length).toBeGreaterThan(reads));
  });
});
