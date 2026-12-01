import type { NavLayout } from "@routeflow/types";
import { buildOperatorNavIndex, type OperatorNavContext } from "./build-operator-nav";
import {
  DEFAULT_NAV_LAYOUT,
  PIN_CAP_LINE,
  editorRows,
  moveRow,
  pinBlock,
  sameNavLayout,
  togglePin,
  toggleHidden,
} from "./nav-layout-editor";

/**
 * W-1499 S2 (item 34 S2): the pure model behind the Settings > Sidebar editor. Rows come from the menu BEFORE the
 * layout (so a hidden page can be shown again), only top-level entries move (`order` ranks group ids and top-level
 * leaf hrefs, never a group's child), pin and hide work on any leaf.
 */
const ctx = (over: Partial<OperatorNavContext> = {}): OperatorNavContext => ({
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
  ...over,
});
const index = (over: Partial<OperatorNavContext> = {}) => buildOperatorNavIndex(ctx(over));
const layout = (extra: Partial<NavLayout> = {}): NavLayout => ({
  pinned: [],
  order: [],
  hidden: [],
  ...extra,
});
const DEFAULT_IDS = [
  "/dashboard",
  "orders",
  "dispatch",
  "/customers",
  "warehouse",
  "finance",
  "reports",
  "/settings",
];

describe("editorRows: the top-level rows the editor lists", () => {
  it("lists every top-level entry in menu order with no saved order", () => {
    const rows = editorRows(index(), [])!;
    expect(rows.map((r) => r.id)).toEqual(DEFAULT_IDS);
    expect(rows.find((r) => r.id === "finance")).toMatchObject({ label: "Finance", group: true });
    expect(rows.find((r) => r.id === "finance")!.leaves.map((l) => l.href)).toContain("/invoices");
    expect(rows.find((r) => r.id === "/customers")).toMatchObject({
      label: "Customers",
      group: false,
      leaves: [{ href: "/customers", label: "Customers" }],
    });
  });

  it("follows the saved order: named ids first, the rest in menu order", () => {
    expect(editorRows(index(), ["finance", "/customers"])!.map((r) => r.id)).toEqual([
      "finance",
      "/customers",
      "/dashboard",
      "orders",
      "dispatch",
      "warehouse",
      "reports",
      "/settings",
    ]);
  });

  it("is null while a gated entry still loads (a skeleton holds its place), so no half menu can be saved", () => {
    expect(editorRows(index({ addonsLoading: true }), [])).toBeNull();
    expect(editorRows(index({ regulatedLoading: true }), [])).toBeNull();
  });
});

describe("moveRow: the order a move sends", () => {
  it("Customers up one lands before Dispatch, every visible row named", () => {
    const rows = editorRows(index(), [])!;
    expect(moveRow(rows, [], "/customers", 2)).toEqual([
      "/dashboard",
      "orders",
      "/customers",
      "dispatch",
      "warehouse",
      "finance",
      "reports",
      "/settings",
    ]);
  });

  it("keeps a saved id the viewer cannot see now (no regulated group today) at the end, never drops it", () => {
    const saved = ["regulated", "finance"];
    const rows = editorRows(index(), saved)!;
    expect(moveRow(rows, saved, "/settings", 0)).toEqual([
      "/settings",
      "finance",
      "/dashboard",
      "orders",
      "dispatch",
      "/customers",
      "warehouse",
      "reports",
      "regulated",
    ]);
  });

  it("an out-of-range move or an unknown id changes nothing (returns the saved order)", () => {
    const rows = editorRows(index(), [])!;
    expect(moveRow(rows, ["finance"], "/dashboard", -1)).toEqual(["finance"]);
    expect(moveRow(rows, ["finance"], "/dashboard", rows.length)).toEqual(["finance"]);
    expect(moveRow(rows, ["finance"], "/invoices", 0)).toEqual(["finance"]);
  });
});

describe("pin and hide", () => {
  const five = ["/orders", "/invoices", "/customers", "/routes", "/products"];

  it("pins up to 5; a sixth is refused with the reason and the layout is unchanged", () => {
    expect(togglePin(layout({ pinned: five.slice(0, 4) }), "/products").pinned).toEqual(five);
    // R-529 item 3 (mac-3 7303653921): the reason is the same full line the editor shows
    expect(pinBlock(layout({ pinned: five }), "/estimates")).toBe(
      "You can pin up to 5 pages. Unpin one to pin another.",
    );
    expect(PIN_CAP_LINE).toBe("You can pin up to 5 pages. Unpin one to pin another.");
    const full = layout({ pinned: five });
    expect(togglePin(full, "/estimates")).toBe(full);
  });

  it("unpins a pinned page even at the cap", () => {
    expect(togglePin(layout({ pinned: five }), "/invoices").pinned).toEqual([
      "/orders",
      "/customers",
      "/routes",
      "/products",
    ]);
    expect(pinBlock(layout({ pinned: five }), "/invoices")).toBeNull();
  });

  it("a hidden page cannot be pinned (it would show nowhere)", () => {
    const l = layout({ hidden: ["/estimates"] });
    expect(pinBlock(l, "/estimates")).toBe("Show this page to pin it.");
    expect(togglePin(l, "/estimates")).toBe(l);
  });

  it("hiding a pinned page unpins it; showing it again does not re-pin", () => {
    const hidden = toggleHidden(layout({ pinned: ["/invoices", "/orders"] }), "/invoices");
    expect(hidden).toEqual(layout({ pinned: ["/orders"], hidden: ["/invoices"] }));
    expect(toggleHidden(hidden, "/invoices")).toEqual(layout({ pinned: ["/orders"] }));
  });

  it("Settings can never be hidden", () => {
    const l = layout();
    expect(toggleHidden(l, "/settings")).toBe(l);
  });
});

describe("reset and compare", () => {
  it("the default layout is three empty lists", () => {
    expect(DEFAULT_NAV_LAYOUT).toEqual({ pinned: [], order: [], hidden: [] });
  });

  it("compares by value, list order included", () => {
    expect(sameNavLayout(layout({ pinned: ["/a"] }), layout({ pinned: ["/a"] }))).toBe(true);
    expect(sameNavLayout(layout({ order: ["a", "b"] }), layout({ order: ["b", "a"] }))).toBe(false);
    expect(sameNavLayout(layout({ hidden: ["/a"] }), layout())).toBe(false);
  });
});
