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

describe("Review sheet (W-1954 A2c)", () => {
  it("opens from the bar with the title in focus, the changes listed, and no chip preselected", async () => {
    await open();
    stageRoutes();
    const dialog = await review();
    expect(within(dialog).getByRole("heading", { name: "Your changes · not saved" })).toHaveFocus();
    expect(
      within(dialog).getByText(/Acme Supply loses Routes and drivers right away\./),
    ).toBeInTheDocument();
    const chips = within(
      within(dialog).getByRole("group", { name: "Why are you making this change?" }),
    ).getAllByRole("button");
    expect(chips.length).toBeGreaterThan(2);
    expect(chips.every((c) => c.getAttribute("aria-pressed") === "false")).toBe(true);
    await waitFor(() =>
      expect(mockDry).toHaveBeenCalledWith("tenant-1", {
        expected: "hash-before-0001",
        reason: "Preview",
        changes: [{ type: "override", key: "routes", action: "DENY" }],
      }),
    );
  });

  it("the tick shows only when the server says so, and its words name the change", async () => {
    mockDry.mockResolvedValue(run({ confirm: "tick", lost: [{ key: "routes", why: "denied" }] }));
    await open();
    stageRoutes();
    const dialog = await review();
    expect(
      await within(dialog).findByRole("checkbox", {
        name: "I checked: Acme Supply loses Routes and drivers.",
      }),
    ).not.toBeChecked();
  });

  it("no tick when the server says none", async () => {
    await open();
    stageRoutes();
    const dialog = await review();
    await waitFor(() => expect(mockDry).toHaveBeenCalled());
    expect(within(dialog).queryByRole("checkbox")).toBeNull();
  });

  it("Save refuses once and names everything missing; one chip and the tick then save with that reason", async () => {
    mockDry.mockResolvedValue(run({ confirm: "tick", lost: [{ key: "routes", why: "denied" }] }));
    mockSave.mockResolvedValue({ changeSetId: "cs-1", hashAfter: "h2", changes: [] });
    await open();
    stageRoutes();
    const dialog = await review();
    await within(dialog).findByRole("checkbox");
    fireEvent.click(within(dialog).getByRole("button", { name: "Save 1 Change" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      "Add a reason and the box that says you checked, then save.",
    );
    expect(mockSave).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Support request" }));
    expect(within(dialog).getByRole("button", { name: "Support request" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    fireEvent.click(within(dialog).getByRole("checkbox"));
    fireEvent.click(within(dialog).getByRole("button", { name: "Save 1 Change" }));
    await waitFor(() => expect(mockSave).toHaveBeenCalledTimes(1));
    expect(mockSave).toHaveBeenCalledWith("tenant-1", {
      expected: "hash-before-0001",
      reason: "Support request",
      changes: [{ type: "override", key: "routes", action: "DENY" }],
    });
  });

  it("removing the last change closes the review, says so, and returns focus to the row", async () => {
    await open();
    stageRoutes();
    const dialog = await review();
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Remove change: Routes and drivers" }),
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.getByText("No changes left.")).toBeInTheDocument();
    expect(screen.getByRole("switch", { name: "Routes and drivers" })).toHaveFocus();
  });

  it("closing the review with changes left returns focus to Review and Save", async () => {
    await open();
    stageRoutes();
    const dialog = await review();
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.getByRole("button", { name: "Review and Save" })).toHaveFocus();
  });

  it("a conflict names its cause, clears the tick, re-reads, and shows the amount as before and after", async () => {
    mockDry.mockResolvedValue(run({ confirm: "tick", lost: [{ key: "routes", why: "denied" }] }));
    mockSave.mockRejectedValue(
      refused(409, {
        code: "FEATURE_INPUTS_CHANGED",
        cause: "EXPIRED",
        expiredKeys: ["buyer_portal"],
      }),
    );
    await open();
    stageRoutes();
    const dialog = await review();
    fireEvent.click(await within(dialog).findByRole("checkbox"));
    fireEvent.click(within(dialog).getByRole("button", { name: "Support request" }));
    mockLoad.mockResolvedValue({
      ...SNAPSHOT,
      inputsHash: "hash-after-0002",
      pricing: { ...PRICING, monthly: 228, override: { monthly: 228, annual: null } },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save 1 Change" }));
    expect(
      await within(dialog).findByText(
        "An exception ended since you opened Setup (Buyer portal). Nothing was saved. Each month was $99.00, now $228.00.",
      ),
    ).toBeInTheDocument();
    expect(mockLoad).toHaveBeenCalledTimes(2);
    expect(within(dialog).getByRole("checkbox")).not.toBeChecked();
    expect(within(dialog).getByRole("button", { name: "Save My 1 Change" })).toBeInTheDocument();
    await waitFor(() =>
      expect(mockDry).toHaveBeenLastCalledWith(
        "tenant-1",
        expect.objectContaining({ expected: "hash-after-0002" }),
      ),
    );
  });

  it("a refusal for a missing end names the row and what to do", async () => {
    mockSave.mockRejectedValue(
      refused(400, { code: "END_DATE_REQUIRED", key: "recurring_invoices" }),
    );
    await open();
    fireEvent.click(screen.getByRole("switch", { name: "Repeat invoices" }));
    fireEvent.click(screen.getByRole("button", { name: /^30 days/ }));
    const dialog = await review();
    fireEvent.click(within(dialog).getByRole("button", { name: "Free trial" }));
    await waitFor(() => expect(mockDry).toHaveBeenCalled());
    await waitFor(() => within(dialog).getByRole("button", { name: "Save 1 Change" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Save 1 Change" }));
    expect(
      await within(dialog).findByText(
        "Choose how long Repeat invoices is free before you save. Nothing was saved.",
      ),
    ).toBeInTheDocument();
  });

  it("after a save the toast offers Undo, the page re-reads, and Undo says what came back", async () => {
    mockSave.mockResolvedValue({ changeSetId: "cs-9", hashAfter: "h2", changes: [] });
    mockUndo.mockResolvedValue({ changeSetId: "cs-10", undoOf: "cs-9" });
    await open();
    stageRoutes();
    const dialog = await review();
    fireEvent.click(within(dialog).getByRole("button", { name: "Free trial" }));
    await waitFor(() => expect(mockDry).toHaveBeenCalled());
    fireEvent.click(within(dialog).getByRole("button", { name: "Save 1 Change" }));
    expect(await screen.findByText("Saved 1 change.")).toBeInTheDocument();
    expect(mockLoad).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("region", { name: "Unsaved changes" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    expect(await screen.findByText("Undone: Routes and drivers is back on.")).toBeInTheDocument();
    expect(mockUndo).toHaveBeenCalledWith("tenant-1", "cs-9", expect.any(String));
  });

  it("staging again puts the toast away", async () => {
    mockSave.mockResolvedValue({ changeSetId: "cs-9", hashAfter: "h2", changes: [] });
    await open();
    stageRoutes();
    const dialog = await review();
    fireEvent.click(within(dialog).getByRole("button", { name: "Free trial" }));
    await waitFor(() => expect(mockDry).toHaveBeenCalled());
    fireEvent.click(within(dialog).getByRole("button", { name: "Save 1 Change" }));
    await screen.findByText("Saved 1 change.");
    fireEvent.click(screen.getByRole("switch", { name: "Buyer portal" }));
    expect(screen.queryByText("Saved 1 change.")).toBeNull();
  });
});

describe("leave guard (W-1954 A2c)", () => {
  it("staged changes hold a beforeunload warning; nothing staged holds none", async () => {
    const add = jest.spyOn(window, "addEventListener");
    await open();
    expect(add.mock.calls.filter(([t]) => t === "beforeunload")).toHaveLength(0);
    stageRoutes();
    expect(add.mock.calls.filter(([t]) => t === "beforeunload")).toHaveLength(1);
    add.mockRestore();
  });

  it("the page tells the tab it was refused, and the tab says why in place", async () => {
    const onDirty = jest.fn();
    const { rerender } = render(
      <SetupTab {...TENANT} initialSection="features" onDirty={onDirty} leaveTry={0} />,
    );
    await screen.findByRole("switch", { name: "Routes and drivers" });
    stageRoutes();
    expect(onDirty).toHaveBeenLastCalledWith(1);
    await act(async () => {
      rerender(<SetupTab {...TENANT} initialSection="features" onDirty={onDirty} leaveTry={1} />);
    });
    expect(screen.getByText("Save or discard your 1 change first.")).toBeInTheDocument();
  });

  it("See History is refused in place while changes are staged", async () => {
    await open();
    expect(screen.getByRole("link", { name: "See History" })).toBeInTheDocument();
    stageRoutes();
    expect(screen.queryByRole("link", { name: "See History" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "See History" }));
    expect(screen.getByText("Save or discard your 1 change first.")).toBeInTheDocument();
  });

  it("a sidebar link is stopped and answered while changes are staged, and goes through after", async () => {
    await open();
    const link = document.createElement("a");
    link.href = "/admin/tenants";
    link.textContent = "Tenants";
    document.body.appendChild(link);
    const go = () => {
      const ev = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 });
      link.dispatchEvent(ev);
      return ev.defaultPrevented;
    };
    expect(go()).toBe(false); // nothing staged: the link is left alone
    stageRoutes();
    await act(async () => {
      expect(go()).toBe(true);
    });
    expect(screen.getByText("Save or discard your 1 change first.")).toBeInTheDocument();
    link.remove();
  });

  it("browser Back is answered, not obeyed, while changes are staged", async () => {
    await open();
    stageRoutes();
    const push = jest.spyOn(window.history, "pushState");
    await act(async () => {
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    expect(push).toHaveBeenCalled(); // the page keeps its place in history
    expect(screen.getByText("Save or discard your 1 change first.")).toBeInTheDocument();
    push.mockRestore();
  });

  it("the history entry the guard added is taken off when the changes are discarded, once per cycle", async () => {
    await open();
    const go = jest.spyOn(window.history, "go").mockImplementation(() => {});
    stageRoutes();
    expect(go).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    expect(go).toHaveBeenCalledTimes(1);
    expect(go).toHaveBeenCalledWith(-1);
    go.mockRestore();
  });

  it("leaving the page while staged does not send the browser back", async () => {
    const { unmount } = render(<SetupTab {...TENANT} initialSection="features" />);
    await screen.findByRole("switch", { name: "Routes and drivers" });
    const go = jest.spyOn(window.history, "go").mockImplementation(() => {});
    stageRoutes();
    unmount();
    expect(go).not.toHaveBeenCalled();
    go.mockRestore();
  });
});

// Fix round 3 (usability re-run): Save is never a silent no-op, and the unanswered choice is asked in the sheet.
describe("Review sheet asks the unanswered choice itself (W-1954 A2c, round 3)", () => {
  it("the free-until choice is inside the sheet; Save says what is missing and focuses it", async () => {
    await open();
    fireEvent.click(screen.getByRole("switch", { name: "Repeat invoices" }));
    const dialog = await review();
    const ask = within(dialog).getByRole("group", { name: "Give Repeat invoices free until" });
    expect(within(ask).getAllByRole("button")).toHaveLength(3);
    expect(mockDry).not.toHaveBeenCalled(); // nothing to check until the end is chosen
    fireEvent.click(within(dialog).getByRole("button", { name: /^Save 1 Change/ }));
    expect(
      await within(dialog).findByText("Choose how long Repeat invoices is free, then save."),
    ).toBeInTheDocument();
    expect(within(ask).getAllByRole("button")[0]).toHaveFocus();
    expect(mockSave).not.toHaveBeenCalled();
  });

  it("choosing in the sheet answers the page's change and the set is checked with its date", async () => {
    await open();
    fireEvent.click(screen.getByRole("switch", { name: "Repeat invoices" }));
    const dialog = await review();
    fireEvent.click(within(dialog).getByRole("button", { name: /^30 days/ }));
    await waitFor(() => expect(mockDry).toHaveBeenCalled());
    expect(within(dialog).queryByRole("group", { name: /free until/ })).toBeNull();
  });

  it("a refused set, then Save: the refusal is said again at the button, never silence", async () => {
    mockDry.mockRejectedValue(
      refused(400, { code: "END_DATE_REQUIRED", key: "recurring_invoices" }),
    );
    await open();
    fireEvent.click(screen.getByRole("switch", { name: "Repeat invoices" }));
    fireEvent.click(screen.getByRole("button", { name: /^30 days/ }));
    const dialog = await review();
    await within(dialog).findByText(/Choose how long Repeat invoices is free/);
    fireEvent.click(within(dialog).getByRole("button", { name: /^Save 1 Change/ }));
    const alert = within(dialog).getByRole("alert");
    expect(alert.textContent).toMatch(/Repeat invoices/);
    expect(mockSave).not.toHaveBeenCalled();
  });

  it("choosing free-until inside the sheet keeps focus inside the dialog", async () => {
    await open();
    fireEvent.click(screen.getByRole("switch", { name: "Repeat invoices" }));
    const dialog = await review();
    within(dialog)
      .getByRole("button", { name: /^30 days/ })
      .focus();
    fireEvent.click(within(dialog).getByRole("button", { name: /^30 days/ }));
    await waitFor(() => expect(mockDry).toHaveBeenCalledTimes(1));
    expect(document.activeElement).not.toBe(document.body);
    expect(screen.getByRole("dialog").contains(document.activeElement)).toBe(true);
  });
});
