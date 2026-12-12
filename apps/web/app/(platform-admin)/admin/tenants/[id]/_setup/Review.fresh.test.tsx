import * as React from "react";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { SetupTab } from "./SetupTab";
import { PRICING, SNAPSHOT, TENANT } from "./setup.fixtures";

jest.mock("next/navigation", () => ({
  useRouter: () => ({ replace: jest.fn(), push: jest.fn() }),
}));
const mockLoad = jest.fn();
jest.mock("./setup-data", () => ({ loadSetup: (id: string) => mockLoad(id) }));
const mockDry = jest.fn();
const mockSave = jest.fn();
jest.mock("./review-api", () => ({
  ...jest.requireActual("./review-api"),
  dryRun: (...a: unknown[]) => mockDry(...a),
  save: (...a: unknown[]) => mockSave(...a),
}));
const mockUndo = jest.fn();
jest.mock("@/lib/platform-admin/feature-changes", () => ({
  undoFeatureChanges: (...a: unknown[]) => mockUndo(...a),
}));

const run = (over: Record<string, unknown> = {}) => ({
  inputsHash: "hash-before-0001",
  stale: false,
  changes: [],
  confirm: "none",
  lost: [],
  ...over,
});
const refused = (status: number, data: Record<string, unknown>) =>
  Object.assign(new Error("refused"), { response: { status, data } });

async function open() {
  render(<SetupTab {...TENANT} initialSection="features" />);
  await screen.findByRole("switch", { name: "Routes and drivers" });
}
const stageRoutes = () =>
  fireEvent.click(screen.getByRole("switch", { name: "Routes and drivers" }));
const review = async () => {
  fireEvent.click(screen.getByRole("button", { name: "Review and Save" }));
  return screen.findByRole("dialog");
};

beforeEach(() => {
  [mockLoad, mockDry, mockSave, mockUndo].forEach((m) => m.mockReset());
  mockLoad.mockResolvedValue(SNAPSHOT);
  mockDry.mockResolvedValue(run());
});

describe("a review starts fresh and a save sends once (fix round 1)", () => {
  it("a second review after a save has no chip preselected", async () => {
    mockSave.mockResolvedValue({ changeSetId: "cs-9", hashAfter: "h2", changes: [] });
    await open();
    stageRoutes();
    let dialog = await review();
    fireEvent.click(within(dialog).getByRole("button", { name: "Free trial" }));
    await waitFor(() => expect(mockDry).toHaveBeenCalled());
    fireEvent.click(within(dialog).getByRole("button", { name: "Save 1 Change" }));
    await screen.findByText("Saved 1 change.");
    fireEvent.click(screen.getByRole("switch", { name: "Buyer portal" }));
    dialog = await review();
    const chips = within(
      within(dialog).getByRole("group", { name: "Why are you making this change?" }),
    ).getAllByRole("button");
    expect(
      chips.filter((c) => c.getAttribute("aria-pressed") === "true").map((c) => c.textContent),
    ).toEqual([]);
  });

  it("a refusal notice goes away once the refused change is removed", async () => {
    mockSave.mockRejectedValue(
      refused(400, { code: "END_DATE_REQUIRED", key: "recurring_invoices" }),
    );
    await open();
    stageRoutes();
    fireEvent.click(screen.getByRole("switch", { name: "Repeat invoices" }));
    fireEvent.click(screen.getByRole("button", { name: /^30 days/ }));
    const dialog = await review();
    fireEvent.click(within(dialog).getByRole("button", { name: "Free trial" }));
    await waitFor(() => expect(mockDry).toHaveBeenCalled());
    fireEvent.click(within(dialog).getByRole("button", { name: "Save 2 Changes" }));
    await within(dialog).findByText(/Choose how long Repeat invoices is free/);
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove change: Repeat invoices" }));
    await waitFor(() => expect(mockDry).toHaveBeenCalledTimes(2));
    expect(within(dialog).queryByText(/Choose how long Repeat invoices is free/)).toBeNull();
  });

  it("after a conflict then a good save, the next review's Save says Save, not Save My", async () => {
    mockSave
      .mockRejectedValueOnce(refused(409, { code: "FEATURE_INPUTS_CHANGED", cause: "CHANGED" }))
      .mockResolvedValue({ changeSetId: "cs-9", hashAfter: "h2", changes: [] });
    await open();
    stageRoutes();
    let dialog = await review();
    fireEvent.click(within(dialog).getByRole("button", { name: "Free trial" }));
    await waitFor(() => expect(mockDry).toHaveBeenCalled());
    fireEvent.click(within(dialog).getByRole("button", { name: "Save 1 Change" }));
    await within(dialog).findByText(/Someone saved a change/);
    await waitFor(() => within(dialog).getByRole("button", { name: "Save My 1 Change" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Save My 1 Change" }));
    await screen.findByText("Saved 1 change.");
    fireEvent.click(screen.getByRole("switch", { name: "Buyer portal" }));
    dialog = await review();
    expect(within(dialog).queryByText(/Someone saved a change/)).toBeNull();
    expect(within(dialog).getByRole("button", { name: /^Save 1 Change$/ })).toBeInTheDocument();
  });

  it("a double-click on Save sends one request", async () => {
    let release: (v: unknown) => void = () => {};
    mockSave.mockReturnValue(new Promise((r) => (release = r)));
    await open();
    stageRoutes();
    const dialog = await review();
    fireEvent.click(within(dialog).getByRole("button", { name: "Free trial" }));
    await waitFor(() => expect(mockDry).toHaveBeenCalled());
    const save = within(dialog).getByRole("button", { name: "Save 1 Change" });
    fireEvent.click(save);
    fireEvent.click(save);
    expect(mockSave).toHaveBeenCalledTimes(1);
    release({ changeSetId: "cs-9", hashAfter: "h2", changes: [] });
    await screen.findByText("Saved 1 change.");
    expect(mockSave).toHaveBeenCalledTimes(1);
  });
});
