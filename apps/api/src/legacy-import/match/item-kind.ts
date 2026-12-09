import type { LegacySalesLineKindValue } from "@routeflow/types/api/enums";
import { DISCOUNT_WORD, FEE_WORD, SHIPPING_WORD, TAX_WORD } from "../adapters/classify-line";

/**
 * OD-4: the pre-tick from the word lists, for a person to confirm. A fee has no kind of its own in the schema: it is OTHER.
 * Never stored by itself, never retypes a line by name.
 */
export function suggestKind(name: string): LegacySalesLineKindValue | null {
  if (TAX_WORD.test(name)) return "TAX";
  if (SHIPPING_WORD.test(name)) return "SHIPPING";
  if (DISCOUNT_WORD.test(name)) return "DISCOUNT";
  if (FEE_WORD.test(name)) return "OTHER";
  return null;
}

/** Until a person marks it, a word-list hit is left out of hint, reorder and product reports. */
export function isExcluded(name: string, marked: LegacySalesLineKindValue | null): boolean {
  return marked === null && suggestKind(name) !== null;
}
