import {
  NAV_GROUP_ID_ALIASES,
  NAV_LAYOUT_MAX_PINNED,
  NAV_LAYOUT_NEVER_HIDDEN,
  interfacePresetById,
  suggestInterfacePreset,
  type NavLayout,
  type NavPreset,
} from "@routeflow/types";
import { applyNavLayout } from "./nav-layout";
import type { NavEntry } from "./nav-config";

/**
 * W-1499 S2 (item 34 S2): the pure model behind Settings > Sidebar. DISPLAY ONLY, like the layout it edits.
 *
 * - Rows are the menu BEFORE the layout (`buildOperatorNavIndex`), so a hidden page is still listed and can be shown.
 * - Only top-level entries move: `order` ranks group ids and top-level leaf hrefs (`applyNavLayout`), never a child.
 * - Pin and hide work on any leaf. A move writes every visible row's id, then any saved id the viewer cannot see now
 *   (a plan-gated group, no regulated sections today) so it is never dropped.
 */

export type EditorLeaf = { href: string; label: string };
/** One movable top-level entry: a group (id from NAV_GROUP_ID_VALUES) or a top-level leaf (id = its href). */
export type EditorRow = { id: string; label: string; group: boolean; leaves: EditorLeaf[] };

export const DEFAULT_NAV_LAYOUT: NavLayout = {
  pinned: [],
  order: [],
  hidden: [],
};

/**
 * The editor's rows in the given order (the same ranking the sidebar uses). Null while a skeleton still holds a gated
 * entry's place: the menu is not known yet, and a move saved now would leave that entry out of `order`.
 */
export function editorRows(indexNav: NavEntry[], order: readonly string[]): EditorRow[] | null {
  if (indexNav.some((e) => e.kind === "skeleton")) return null;
  const ranked = applyNavLayout(indexNav, { pinned: [], order: [...order], hidden: [] });
  return ranked.flatMap((e): EditorRow[] => {
    if (e.kind === "leaf")
      return [
        { id: e.href, label: e.label, group: false, leaves: [{ href: e.href, label: e.label }] },
      ];
    if (e.kind === "group" && e.id !== "pinned")
      return [
        {
          id: e.id,
          label: e.label,
          group: true,
          leaves: e.children.map((c) => ({ href: c.href, label: c.label })),
        },
      ];
    return [];
  });
}

/** The `order` after moving row `id` to position `to` (0-based); the saved order unchanged when the move is not valid. */
export function moveRow(
  rows: EditorRow[],
  saved: readonly string[],
  id: string,
  to: number,
): string[] {
  const ids = rows.map((r) => r.id);
  const from = ids.indexOf(id);
  if (from < 0 || to < 0 || to >= ids.length || from === to) return [...saved];
  ids.splice(to, 0, ...ids.splice(from, 1));
  // A saved id that names a visible row through its alias (`orders` for `sales`, W-1500) is that row: never kept twice.
  const shown = (s: string) =>
    ids.includes(s) ||
    (Object.hasOwn(NAV_GROUP_ID_ALIASES, s) && ids.includes(NAV_GROUP_ID_ALIASES[s]));
  return [...ids, ...saved.filter((s) => !shown(s))];
}

/** SA-C (R-529 item 3): the one pin-cap sentence, shown on the cap line and as the disabled Pin button's reason. */
export const PIN_CAP_LINE = `You can pin up to ${NAV_LAYOUT_MAX_PINNED} pages. Unpin one to pin another.`;

/** Why `href` cannot be pinned now, or null when it can (an already pinned page can always be unpinned). */
export function pinBlock(layout: NavLayout, href: string): string | null {
  if (layout.pinned.includes(href)) return null;
  if (layout.hidden.includes(href)) return "Show this page to pin it.";
  if (layout.pinned.length >= NAV_LAYOUT_MAX_PINNED) return PIN_CAP_LINE;
  return null;
}

/** Pin or unpin `href` (pins keep the order they were added in); the same layout object when refused. */
export function togglePin(layout: NavLayout, href: string): NavLayout {
  if (layout.pinned.includes(href))
    return { ...layout, pinned: layout.pinned.filter((p) => p !== href) };
  if (pinBlock(layout, href)) return layout;
  return { ...layout, pinned: [...layout.pinned, href] };
}

/** Hide or show `href`. Hiding unpins it; Settings is never hidden (the same object back). */
export function toggleHidden(layout: NavLayout, href: string): NavLayout {
  if (href === NAV_LAYOUT_NEVER_HIDDEN) return layout;
  if (layout.hidden.includes(href))
    return { ...layout, hidden: layout.hidden.filter((h) => h !== href) };
  return {
    ...layout,
    pinned: layout.pinned.filter((p) => p !== href),
    hidden: [...layout.hidden, href],
  };
}

const sameList = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((x, i) => x === b[i]);

/** Equal by value, list order included (order and pin order both matter); a missing preset is classic. */
export function sameNavLayout(a: NavLayout, b: NavLayout): boolean {
  return (
    navPresetOf(a) === navPresetOf(b) &&
    sameList(a.pinned, b.pinned) &&
    sameList(a.order, b.order) &&
    sameList(a.hidden, b.hidden)
  );
}

// ── W-1500 (item 35): the grouping presets ─────────────────────────────────────────────────────────────

/** The preset a layout is on; a missing preset is classic. */
export function navPresetOf(layout: NavLayout): NavPreset {
  return layout.preset ?? "classic";
}

/**
 * The draft after choosing a preset. Pins, order and hidden pages are kept (an admin's own choices are never wiped).
 * Invoice-led also puts Finance first and pins Invoices first (shown again if it was hidden), never past 5 pins.
 */
export function applyNavPreset(layout: NavLayout, preset: NavPreset): NavLayout {
  if (preset !== "invoice-led") return { ...layout, preset };
  const pinned = layout.pinned.includes("/invoices")
    ? layout.pinned
    : layout.pinned.length < NAV_LAYOUT_MAX_PINNED
      ? ["/invoices", ...layout.pinned]
      : layout.pinned;
  return {
    preset,
    pinned,
    order: ["finance", ...layout.order.filter((o) => o !== "finance")],
    hidden: layout.hidden.filter((h) => h !== "/invoices"),
  };
}

/**
 * Which preset to mark Suggested: invoice-led for a business that neither delivers nor runs a counter (it bills), else
 * classic. A suggestion only: nothing changes until an admin chooses it and saves (owner question 1, W-1500).
 */
export function suggestNavPreset(o: { delivery: boolean; counter: boolean }): NavPreset {
  return interfacePresetById(suggestInterfacePreset(o)).navPreset ?? "classic"; // W-1501: the one rule is the table's
}
