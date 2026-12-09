// ─── Which saved layout row wins (W-1497 PR-A, A8) ───────────────────────────────────────────────────────

import { SURFACE_SCOPE_VALUES } from "./enums";

/** The slots of a layout chain (the saved scopes, pinned to Prisma in enums.ts, plus the code default). TENANT is reserved: PR-A never reads it (NAV will). */
export const LAYOUT_SOURCE_VALUES = [...SURFACE_SCOPE_VALUES, "BUILT_IN"] as const;
export type LayoutSource = (typeof LAYOUT_SOURCE_VALUES)[number];

/** The winner of a chain: the slot it came from and its row (null for the built-in default). */
export interface LayoutPick<T> {
  source: LayoutSource;
  row: T | null;
}
