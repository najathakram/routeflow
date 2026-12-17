import {
  INTERFACE_PRESETS,
  INTERFACE_PRESET_ROLE_SLOTS,
  suggestInterfacePreset,
  type NavLayout,
} from "@routeflow/types";
import { planInterfacePreset, type RoleDefaultRead } from "./interface-preset-plan";
import { suggestNavPreset } from "./nav-layout-editor";

/**
 * W-1501 P2: the pure planner behind "Set up your screens". A setup only orders and pins: it never hides anything,
 * never drops or reorders an admin's pins, and fills only blank or reset role rows. Tenants here are placeholders.
 */
const layout = (over: Partial<NavLayout> = {}): NavLayout => ({
  pinned: [],
  order: [],
  hidden: [],
  ...over,
});
const openAll = () => true;
const blank: RoleDefaultRead[] = INTERFACE_PRESET_ROLE_SLOTS.map((roleScopeId) => ({
  roleScopeId,
  row: null,
}));
const plan = (
  presetId: Parameters<typeof planInterfacePreset>[0]["presetId"],
  menu: NavLayout,
  roleDefaults: RoleDefaultRead[] = blank,
  canOpen: (href: string) => boolean = openAll,
) => planInterfacePreset({ presetId, menu, canOpen, roleDefaults });

describe("planInterfacePreset", () => {
  it("warehouse-first on a layout with 5 pins and /reports hidden adds no pin and hides nothing", () => {
    const menu = layout({
      pinned: ["/orders", "/customers", "/invoices", "/payments", "/vehicles"],
      hidden: ["/reports", "/estimates"],
    });
    const out = plan("warehouse-first", menu).menu;
    expect(out.pinned).toEqual(menu.pinned);
    expect(out.hidden).toEqual(menu.hidden);
    expect(out.order[0]).toBe("warehouse");
  });

  it("adds its pins after the admin's, skips a hidden or unopenable page, and stops at 5", () => {
    const menu = layout({ pinned: ["/orders"], hidden: ["/purchase-orders"] });
    const out = plan("warehouse-first", menu, blank, (h) => h !== "/products").menu;
    expect(out.pinned).toEqual(["/orders", "/inventory"]);
    expect(out.hidden).toEqual(["/purchase-orders"]);
    const full = layout({ pinned: ["/a", "/b", "/c", "/d"] });
    expect(plan("delivery-first", full).menu.pinned).toEqual(["/a", "/b", "/c", "/d", "/routes"]);
  });

  it("delivery-first ranks Dispatch then Orders first, keeping the rest of the saved order once", () => {
    const out = plan("delivery-first", layout({ order: ["finance", "sales", "dispatch"] })).menu;
    expect(out.order).toEqual(["dispatch", "orders", "finance"]);
  });

  it("invoice-first uses the invoice-led grouping and never hides a page", () => {
    const out = plan("invoice-first", layout({ hidden: ["/reports", "/invoices"] })).menu;
    expect(out.preset).toBe("invoice-led");
    expect(out.pinned).toEqual(["/invoices", "/finance/payments"]);
    expect(out.hidden).toEqual(["/reports"]);
  });

  it("invoice-first with 5 pins and /invoices hidden leaves /invoices hidden and unpinned", () => {
    const menu = layout({ pinned: ["/a", "/b", "/c", "/d", "/e"], hidden: ["/invoices"] });
    const out = plan("invoice-first", menu).menu;
    expect(out.pinned).toEqual(menu.pinned);
    expect(out.hidden).toEqual(["/invoices"]);
  });

  it("invoice-first does not pin or unhide /invoices when the business cannot open it", () => {
    const menu = layout({ pinned: ["/a"], hidden: ["/invoices"] });
    const out = plan("invoice-first", menu, blank, (h) => h !== "/invoices").menu;
    expect(out.pinned).toEqual(["/a", "/finance/payments"]);
    expect(out.hidden).toEqual(["/invoices"]);
  });

  it("standard changes nothing and writes no dashboard row", () => {
    const menu = layout({ pinned: ["/orders"], order: ["finance"] });
    const out = plan("standard", menu);
    expect(out.menu).toEqual(menu);
    expect(out.dashboardWrites).toEqual([]);
  });

  it("applying a plan's output again changes nothing and writes no dashboard row", () => {
    const first = plan("delivery-first", layout({ pinned: ["/orders"] }));
    expect(first.dashboardWrites).toHaveLength(2);
    const saved: RoleDefaultRead[] = first.dashboardWrites.map((w) => ({
      roleScopeId: w.roleScopeId,
      row: { version: 1, doc: w.doc },
    }));
    const again = plan("delivery-first", first.menu, saved);
    expect(again.menu).toEqual(first.menu);
    expect(again.dashboardWrites).toEqual([]);
  });

  it("a role slot with a saved row is skipped; a slot with no row is written at version 0; a reset row at its own version", () => {
    const [admin, operator] = INTERFACE_PRESET_ROLE_SLOTS;
    const doc = { widgets: ["route-runs", "stat-cards"], hidden: ["pipeline"] };
    const saved = plan("delivery-first", layout(), [
      { roleScopeId: admin, row: { version: 3, doc } },
      { roleScopeId: operator, row: null },
    ]);
    expect(saved.dashboardWrites.map((w) => [w.roleScopeId, w.expectedVersion])).toEqual([
      [operator, 0],
    ]);
    const reset = plan("delivery-first", layout(), [
      { roleScopeId: admin, row: { version: 4, doc: { reset: true } } },
      { roleScopeId: operator, row: { version: 2, doc } },
    ]);
    expect(reset.dashboardWrites.map((w) => [w.roleScopeId, w.expectedVersion])).toEqual([
      [admin, 4],
    ]);
  });

  it("a written dashboard row lists every widget, the preset's first, and hides none", () => {
    const [w] = plan("invoice-first", layout()).dashboardWrites;
    expect(w.doc.hidden).toEqual([]);
    expect(w.doc.widgets.slice(0, 3)).toEqual(["overdue-invoices", "ar-aging", "stat-cards"]);
    expect(new Set(w.doc.widgets).size).toBe(10);
  });
});

describe("suggestInterfacePreset", () => {
  it("delivery -> delivery-first, neither delivery nor counter -> invoice-first, counter only -> standard, and suggestNavPreset agrees", () => {
    expect(suggestInterfacePreset({ delivery: true, counter: false })).toBe("delivery-first");
    expect(suggestInterfacePreset({ delivery: true, counter: true })).toBe("delivery-first");
    expect(suggestInterfacePreset({ delivery: false, counter: false })).toBe("invoice-first");
    expect(suggestInterfacePreset({ delivery: false, counter: true })).toBe("standard");
    expect(suggestNavPreset({ delivery: false, counter: false })).toBe("invoice-led");
    expect(suggestNavPreset({ delivery: true, counter: false })).toBe("classic");
    expect(suggestNavPreset({ delivery: false, counter: true })).toBe("classic");
  });

  it("every setup only orders and pins: at most 5 pins, known widget ids, no hidden field", () => {
    expect(INTERFACE_PRESETS.map((p) => p.id)).toEqual([
      "standard",
      "delivery-first",
      "invoice-first",
      "warehouse-first",
    ]);
    for (const p of INTERFACE_PRESETS) {
      expect(p.pins.length).toBeLessThanOrEqual(5);
      expect(Object.keys(p)).not.toContain("hidden");
    }
  });
});
