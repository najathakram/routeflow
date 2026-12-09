import type { LegacySalesLineKindValue } from "@routeflow/types/api/enums";
import { DISCOUNT_WORD, FEE_WORD, SHIPPING_WORD, TAX_WORD } from "../adapters/classify-line";
import { hasExclusionWord } from "../legacy-predicates";

/**
 * OD-4: the pre-tick from the word lists, for a person to confirm, tested in classifyLine's order (a fee before a
 * discount). A fee has no kind of its own in the schema: it is OTHER. Never stored by itself, never retypes a line.
 */
export function suggestKind(name: string): LegacySalesLineKindValue | null {
  if (TAX_WORD.test(name)) return "TAX";
  if (FEE_WORD.test(name) && !SHIPPING_WORD.test(name)) return "OTHER";
  if (DISCOUNT_WORD.test(name)) return "DISCOUNT";
  if (SHIPPING_WORD.test(name)) return "SHIPPING";
  return null;
}

/** Until a person marks it, a hit of the predicate's own word set is left out of hint, reorder and product reports. */
export function isExcluded(name: string, marked: LegacySalesLineKindValue | null): boolean {
  return marked === null && hasExclusionWord(name);
}
