// ─── Dashboard layout doc (W-1497 PR2) ───────────────────────────────────────────────────────────────
//
// The shape saved in `SurfaceLayout.doc` for `SurfaceKind.DASHBOARD` (Prisma, platform.prisma), and the pure rules that
// turn a saved doc (or none) into the list the page renders. Nothing here reads or writes the database and nothing here
// is a permission: whether a widget may show is the widget table's `mayUse` (apps/web .../_widgets/registry.tsx), which
// asks `mayUse` in ./surface-access. A layout only orders and hides what the viewer already may see.

/** The widget ids the dashboard table knows, in the order the page renders them (the web table pins its own ids to this). */
export const DASHBOARD_WIDGET_ID_VALUES = [
  "stat-cards",
  "pipeline",
  "ar-aging",
  "overdue-invoices",
  "urgent-orders",
  "route-runs",
  "driver-status",
  "low-stock",
  "ops-figures",
  "recent-orders",
] as const;
export type DashboardLayoutWidgetId = (typeof DASHBOARD_WIDGET_ID_VALUES)[number];

/**
 * One saved dashboard layout. `version` is the compare-and-set token of the row it came from (0 = no row yet).
 * `widgets` is the order to render; `hidden` holds the ids the person chose to hide, so a widget added later is
 * merged in but a hidden one never comes back.
 */
export interface LayoutDoc {
  version: number;
  widgets: string[];
  hidden: string[];
}

/**
 * The built-in default for a role scope id (`builtin:OPERATOR`, `builtin:CUSTOMER`, ...): exactly the sections the page
 * showed that role before its sections became widgets. A scope id that is not a built-in role (a custom StaffRole id)
 * is a staff member, so it gets the staff list (owner Q4, recommended answer; the one line to revert is the `staff` arm).
 */
export function defaultLayoutFor(roleScopeId: string): LayoutDoc {
  const widgets =
    roleScopeId === "builtin:CUSTOMER"
      ? ["stat-cards", "recent-orders"]
      : roleScopeId === "builtin:DRIVER"
        ? ["stat-cards"]
        : [...DASHBOARD_WIDGET_ID_VALUES];
  return { version: 0, widgets, hidden: [] };
}

function ids(value: unknown): string[] | null {
  return Array.isArray(value) && value.every((v) => typeof v === "string")
    ? (value as string[])
    : null;
}

/**
 * Saved doc (or anything the column holds) + the effective default (the ROLE row, else the built-in) + the row's `version`
 * column -> the doc to render. Pure. The version is the ROW's compare-and-set token (never the doc JSON's), clamped to a
 * whole number >= 0, and is carried even when the doc is unreadable. Unreadable or missing doc -> the effective default.
 * Otherwise: drop ids the table does not know and repeats, let `hidden` win over `widgets` for an id in both, then merge
 * every default id the doc neither lists nor hides: it goes after its nearest preceding default id the person still has,
 * else last. Ids an admin removed from the default stay for people who kept them. Nothing is copied into a saved row.
 */
export function resolveLayoutDoc(
  saved: unknown,
  effectiveDefault: LayoutDoc,
  rowVersion = 0,
): LayoutDoc {
  const version = Number.isInteger(rowVersion) && rowVersion > 0 ? rowVersion : 0;
  const fallback = {
    version,
    widgets: [...effectiveDefault.widgets],
    hidden: [...effectiveDefault.hidden],
  };
  const obj = saved && typeof saved === "object" ? (saved as Record<string, unknown>) : null;
  const widgets = obj ? ids(obj.widgets) : null;
  if (!obj || !widgets) return fallback;
  const known = new Set<string>(DASHBOARD_WIDGET_ID_VALUES);
  const hiddenIn = ids(obj.hidden) ?? [];
  const hidden = hiddenIn.filter((id, i) => known.has(id) && hiddenIn.indexOf(id) === i);
  const merged = widgets.filter(
    (id, i) => known.has(id) && widgets.indexOf(id) === i && !hidden.includes(id),
  );
  const order = fallback.widgets.filter((id) => known.has(id));
  order.forEach((id, i) => {
    if (merged.includes(id) || hidden.includes(id)) return;
    let at = merged.length;
    for (let j = i - 1; j >= 0; j -= 1) {
      const prev = order[j];
      const k = prev === undefined ? -1 : merged.indexOf(prev);
      if (k >= 0) {
        at = k + 1;
        break;
      }
    }
    merged.splice(at, 0, id);
  });
  return { version, widgets: merged, hidden };
}
