import { defaultLayoutFor, type LayoutDoc } from "@routeflow/types";
import {
  hideWidget,
  isChanged,
  moveVisible,
  resetDraft,
  showWidget,
  startDraft,
  toWrite,
  undoDraft,
  visibleOf,
} from "./edit-draft";

const base = (): LayoutDoc => ({
  version: 3,
  widgets: ["stat-cards", "pipeline", "route-runs", "low-stock", "recent-orders"],
  hidden: [],
});
// The routes add-on is off: route-runs is in the saved doc but not drawn.
const drawn = (id: string) => id !== "route-runs";

describe("edit draft (W-1497 PR-C, A13)", () => {
  it("Done while the routes add-on is off keeps route-runs at its saved index", () => {
    let d = startDraft(base());
    expect(visibleOf(d, drawn)).toEqual(["stat-cards", "pipeline", "low-stock", "recent-orders"]);
    d = moveVisible(d, drawn, "recent-orders", 0);
    const write = toWrite(d, base());
    expect(write).toEqual({
      doc: {
        widgets: ["recent-orders", "stat-cards", "route-runs", "pipeline", "low-stock"],
        hidden: [],
      },
    });
    expect(write && "doc" in write && write.doc?.widgets).toContain("route-runs");
    const widgets = (write as { doc: { widgets: string[] } }).doc.widgets;
    expect(widgets.indexOf("route-runs")).toBe(2);
  });

  it("Done with no changes sends no write", () => {
    expect(toWrite(startDraft(base()), base())).toBeNull();
    const moved = moveVisible(startDraft(base()), drawn, "pipeline", 0);
    const back = moveVisible(moved, drawn, "pipeline", 1);
    expect(isChanged(back, base())).toBe(false);
  });

  it("Reset then Cancel restores the saved layout and sends no write", () => {
    const saved = startDraft(base());
    const reset = resetDraft(saved, defaultLayoutFor("builtin:OPERATOR"));
    expect(reset.widgets).toEqual(defaultLayoutFor("builtin:OPERATOR").widgets);
    // Done on a reset sends the tombstone request (doc: null); nothing is sent until then.
    expect(toWrite(reset, base())).toEqual({ doc: null });
    // Undo (or Cancel, which drops the draft) brings the saved layout back, and it is not a change.
    const undone = undoDraft(reset);
    expect(undone.widgets).toEqual(base().widgets);
    expect(toWrite(undone, base())).toBeNull();
  });

  it("hide goes into hidden, never just dropped; Undo puts it back where it was", () => {
    let d = startDraft(base());
    d = hideWidget(d, "pipeline");
    expect(d.widgets).not.toContain("pipeline");
    expect(d.hidden).toContain("pipeline");
    d = undoDraft(d);
    expect(d.widgets).toEqual(base().widgets);
    expect(d.hidden).toEqual([]);
  });

  it("showing a hidden widget appends it and takes it out of hidden", () => {
    const hid: LayoutDoc = { version: 1, widgets: ["stat-cards"], hidden: ["low-stock"] };
    const d = showWidget(startDraft(hid), "low-stock");
    expect(d.widgets).toEqual(["stat-cards", "low-stock"]);
    expect(d.hidden).toEqual([]);
  });
});

describe("doc cap (PR-A: 32 ids in all, widgets + hidden combined)", () => {
  it("adding past 32 ids in all is refused; moving an id between the lists is not an add", () => {
    const widgets = Array.from({ length: 30 }, (_, i) => `w${i}`);
    const full: LayoutDoc = { version: 1, widgets, hidden: ["h1", "h2"] };
    const d = startDraft(full);
    expect(showWidget(d, "brand-new")).toBe(d);
    const un = showWidget(d, "h1");
    expect(un.widgets).toContain("h1");
    expect(un.widgets.length + un.hidden.length).toBe(32);
    const hid = hideWidget(d, "w0");
    expect(hid.widgets.length + hid.hidden.length).toBe(32);
  });
});
