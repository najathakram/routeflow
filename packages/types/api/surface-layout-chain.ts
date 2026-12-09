// ─── Which saved layout row wins (W-1497 PR-A, A8) ───────────────────────────────────────────────────────

/** The slots of a layout chain, most specific first. TENANT is reserved: PR-A never reads it (NAV will). */
export const LAYOUT_SOURCE_VALUES = ["USER", "ROLE", "TENANT", "BUILT_IN"] as const;
export type LayoutSource = (typeof LAYOUT_SOURCE_VALUES)[number];

/** The winner of a chain: the slot it came from and its row (null for the built-in default). */
export interface LayoutPick<T> {
  source: LayoutSource;
  row: T | null;
}
