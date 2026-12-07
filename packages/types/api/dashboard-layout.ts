// ─── Dashboard layout doc (W-1497 PR2) ───────────────────────────────────────────────────────────────
//
// The shape saved in `SurfaceLayout.doc` for `SurfaceKind.DASHBOARD` (Prisma, platform.prisma), and the pure rules that
// turn a saved doc (or none) into the list the page renders. Nothing here reads or writes the database and nothing here
// is a permission: whether a widget may show is the widget table's `mayUse` (apps/web .../_widgets/registry.tsx), which
// asks `mayUse` in ./surface-access. A layout only orders and hides what the viewer already may see.

/** The widget ids the dashboard table knows, in the order the page renders them (the web table pins its own ids to this). */
export const DASHBOARD_WIDGET_ID_VALUES = [
  "stat-cards",
  "ar-aging",
  "overdue-invoices",
  "low-stock",
] as const;
export type DashboardLayoutWidgetId = (typeof DASHBOARD_WIDGET_ID_VALUES)[number];

/**
 * One saved dashboard layout. `version` is the compare-and-set token of the row it came from (0 = no row yet).
 * `widgets` is the order to render; `hidden` holds the ids the person chose to hide, so a widget added later is
 * appended but a hidden one never comes back.
 */
export interface LayoutDoc {
  version: number;
  widgets: string[];
  hidden: string[];
}

/** The built-in default for a role scope id (`builtin:OPERATOR`, `builtin:TENANT_ADMIN`; StaffRole ids come later). */
export function defaultLayoutFor(roleScopeId: string): LayoutDoc {
  const staff = roleScopeId === "builtin:OPERATOR" || roleScopeId === "builtin:TENANT_ADMIN";
  return {
    version: 0,
    widgets: staff ? [...DASHBOARD_WIDGET_ID_VALUES] : ["stat-cards"],
    hidden: [],
  };
}

function ids(value: unknown): string[] | null {
  return Array.isArray(value) && value.every((v) => typeof v === "string")
    ? (value as string[])
    : null;
}

/**
 * Saved doc (or anything the column holds) + the role scope id -> the doc to render. Pure.
 * Unreadable or missing -> the role default. Otherwise: drop ids the table does not know and repeats, then append every
 * default id the doc neither lists nor hides, in default order. The saved `version` is carried.
 */
export function resolveLayoutDoc(saved: unknown, roleScopeId: string): LayoutDoc {
  const fallback = defaultLayoutFor(roleScopeId);
  const obj = saved && typeof saved === "object" ? (saved as Record<string, unknown>) : null;
  const widgets = obj ? ids(obj.widgets) : null;
  if (!obj || !widgets) return fallback;
  const known = new Set<string>(DASHBOARD_WIDGET_ID_VALUES);
  const hiddenIn = ids(obj.hidden) ?? [];
  const hidden = hiddenIn.filter((id, i) => known.has(id) && hiddenIn.indexOf(id) === i);
  const kept = widgets.filter((id, i) => known.has(id) && widgets.indexOf(id) === i);
  const appended = fallback.widgets.filter((id) => !kept.includes(id) && !hidden.includes(id));
  const version =
    typeof obj.version === "number" && Number.isInteger(obj.version) ? obj.version : 0;
  return { version, widgets: [...kept, ...appended], hidden };
}
