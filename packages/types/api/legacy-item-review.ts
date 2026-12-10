import type { LegacySalesLineKindValue } from "./enums";

/** W-1437 PR-12 (OD-3): what every screen and report reads for a source item whose unit no person confirmed. */
export const UNIT_UNKNOWN_TEXT = "unit unknown";

export type LegacyItemMatchKind =
  "ALIAS" | "EXACT" | "NORMALISED" | "AMBIGUOUS" | "SUGGESTED" | "UNMATCHED";

/** One source item of the staged history, as the review screen reads it. */
export interface LegacyItemReviewRow {
  sourceItemKey: string;
  lines: number;
  match: LegacyItemMatchKind;
  productId: string | null;
  ignore: boolean;
  /** The kind a person marked; null until marked (OD-4). */
  itemKind: LegacySalesLineKindValue | null;
  /** Pre-tick from the word lists. Never stored until a person confirms it. */
  suggestedKind: LegacySalesLineKindValue | null;
  /** A word-list hit nobody marked: left out of hint, reorder and product reports. */
  excluded: boolean;
  /** The unit a person confirmed; null reads UNIT_UNKNOWN_TEXT. */
  unitLabel: string | null;
  unitText: string;
  /** The near names for a person to pick from (AMBIGUOUS and SUGGESTED rows); never a confirmed match. */
  suggestions: { productId: string; name: string }[];
  /** Pre-fill from the price ratio, else the boxed default. A suggestion, never stored unconfirmed. */
  suggestedUnit: string | null;
}

/** GET legacy-import/review/items. An object, so paging can add `total` later without breaking a reader. */
export interface LegacyItemReviewList {
  items: LegacyItemReviewRow[];
}
