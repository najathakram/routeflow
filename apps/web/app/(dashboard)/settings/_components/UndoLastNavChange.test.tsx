import * as React from "react";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import type { NavLayout } from "@routeflow/types";
import { renderWithProviders } from "@/test-utils/render";
import { apiClient } from "@/lib/api-client";
import { UndoLastNavChange } from "./UndoLastNavChange";

jest.mock("@/lib/api-client", () => ({
  apiClient: { get: jest.fn(), patch: jest.fn() },
}));
const get = apiClient.get as jest.Mock;
const patch = apiClient.patch as jest.Mock;

/** IF-7a 7a-2: the "Undo last change" button (TENANT_ADMIN). */
const layout = (extra: Partial<NavLayout> = {}): NavLayout => ({
  pinned: [],
  order: [],
  hidden: [],
  ...extra,
});

function renderUndo(previous: NavLayout | null | Error, disabled = false) {
  if (previous instanceof Error) get.mockRejectedValue(previous);
  else get.mockResolvedValue({ data: { previous } });
  patch.mockImplementation((_url: string, body: NavLayout) => Promise.resolve({ data: body }));
  return renderWithProviders(<UndoLastNavChange disabled={disabled} />);
}

beforeEach(() => {
  get.mockReset();
  patch.mockReset();
});

describe("UndoLastNavChange", () => {
  it("is disabled, and sends nothing, when there is no earlier layout", async () => {
    renderUndo(null);
    await waitFor(() => expect(get).toHaveBeenCalledWith("/settings/nav-layout/previous"));
    const btn = screen.getByRole("button", { name: "Undo last change" });
    await waitFor(() => expect(btn).toBeDisabled());
    fireEvent.click(btn);
    expect(patch).not.toHaveBeenCalled();
  });

  it("is disabled when the read fails", async () => {
    renderUndo(new Error("boom"));
    await waitFor(() => expect(get).toHaveBeenCalled());
    expect(screen.getByRole("button", { name: "Undo last change" })).toBeDisabled();
  });

  it("a click saves the earlier layout through PATCH /settings/nav-layout", async () => {
    const before = layout({ pinned: ["/invoices"], hidden: ["/returns"], preset: "invoice-led" });
    renderUndo(before);
    const btn = screen.getByRole("button", { name: "Undo last change" });
    await waitFor(() => expect(btn).toBeEnabled());
    fireEvent.click(btn);
    await waitFor(() => expect(patch).toHaveBeenCalledTimes(1));
    expect(patch).toHaveBeenCalledWith("/settings/nav-layout", before);
  });

  it("stays disabled while the editor holds unsaved changes", async () => {
    renderUndo(layout({ pinned: ["/orders"] }), true);
    await waitFor(() => expect(get).toHaveBeenCalled());
    expect(screen.getByRole("button", { name: "Undo last change" })).toBeDisabled();
  });
});
