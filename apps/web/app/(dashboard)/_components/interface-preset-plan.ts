import {
  DASHBOARD_WIDGET_ID_VALUES,
  INTERFACE_PRESET_ROLE_SLOTS,
  NAV_GROUP_ID_ALIASES,
  NAV_LAYOUT_MAX_PINNED,
  interfacePresetById,
  type InterfacePresetId,
  type NavLayout,
} from "@routeflow/types";
import { applyNavPreset } from "./nav-layout-editor";

/**
 * W-1501 P2 (C3-C5): the pure plan behind "Set up your screens". A setup only orders and pins. It never adds to `hidden`
 * (menu or dashboard), never drops or reorders an admin's pins (its own come after, up to the cap), and writes dashboard
 * rows only into the two built-in role slots, only where a slot is blank or was reset. The caller reads fresh first, then
 * runs the writes (dashboard first, menu last) through the existing writers; the plan is idempotent.
 */

/** A role slot as read from GET /layouts/dashboard/roles/:id: its saved row, or null when there is none. */
export interface RoleDefaultRead {
  roleScopeId: string;
  row: { version: number; doc: unknown } | null;
}

/** One PUT /layouts/dashboard/roles/:roleScopeId body. */
export interface DashboardWrite {
  roleScopeId: string;
  expectedVersion: number;
  doc: { widgets: string[]; hidden: string[] };
}

export interface InterfacePresetPlan {
  menu: NavLayout;
  dashboardWrites: DashboardWrite[];
}

const isReset = (doc: unknown): boolean =>
  !!doc && typeof doc === "object" && (doc as { reset?: unknown }).reset === true;

export function planInterfacePreset(input: {
  presetId: InterfacePresetId;
  /** The menu as just read. */
  menu: NavLayout;
  /** Whether this business can open the page (plan gates, `mayUse`); a pin it cannot open is left out. */
  canOpen: (href: string) => boolean;
  roleDefaults: readonly RoleDefaultRead[];
}): InterfacePresetPlan {
  const preset = interfacePresetById(input.presetId);
  const base = preset.navPreset ? applyNavPreset(input.menu, preset.navPreset) : input.menu;

  // Rank the setup's ids first; a saved id naming the same row through its alias (`sales` for `orders`) is not kept twice.
  const first = new Set(preset.navFirst);
  const same = (id: string) => first.has(id) || first.has(NAV_GROUP_ID_ALIASES[id] ?? "");
  const order = preset.navFirst.length
    ? [...preset.navFirst, ...base.order.filter((id) => !same(id))]
    : base.order;

  // Its pins come after the admin's, skip a page already pinned, hidden or not openable, and stop at the cap.
  // A setup never changes `hidden`. `applyNavPreset` may add /invoices (and unhide it): keep that pin only when the page
  // can be opened and is not hidden; the admin's own pins stay as they are.
  const hidden = input.menu.hidden;
  const pinned = base.pinned.filter(
    (h) => input.menu.pinned.includes(h) || (input.canOpen(h) && !hidden.includes(h)),
  );
  for (const href of preset.pins) {
    if (pinned.length >= NAV_LAYOUT_MAX_PINNED) break;
    if (pinned.includes(href) || hidden.includes(href) || !input.canOpen(href)) continue;
    pinned.push(href);
  }
  const menu: NavLayout = { ...base, pinned, order, hidden };

  const widgets = [
    ...preset.dashboardFirst,
    ...DASHBOARD_WIDGET_ID_VALUES.filter((id) => !preset.dashboardFirst.includes(id)),
  ];
  const dashboardWrites: DashboardWrite[] = [];
  if (preset.dashboardFirst.length) {
    for (const slot of INTERFACE_PRESET_ROLE_SLOTS) {
      const read = input.roleDefaults.find((r) => r.roleScopeId === slot);
      if (!read || (read.row && !isReset(read.row.doc))) continue; // a saved row is the admin's
      dashboardWrites.push({
        roleScopeId: slot,
        expectedVersion: read.row?.version ?? 0,
        doc: { widgets, hidden: [] },
      });
    }
  }
  return { menu, dashboardWrites };
}
