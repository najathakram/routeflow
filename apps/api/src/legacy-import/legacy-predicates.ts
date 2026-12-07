import type { LineKind } from "./adapters/canonical";
import { FEE_WORD, SHIPPING_WORD, TAX_WORD } from "./adapters/classify-line";

export interface ProductUseInput {
  kind: LineKind;
  itemName: string | null;
  description: string | null;
  quantity: number | null;
  total: number | null;
  /** The document is a void QuickBooks marked (listed, not stored). */
  voided?: boolean;
  /** "NEGATIVE_UNKNOWN" and "CREDIT_MEMO" are credit documents (Q6). */
  documentKind?: string;
}

/**
 * The ONE predicate for "this line counts as a product use" (hint, reorder, product reports).
 * OD-4: until an item's kind is marked at review, a word-list hit (shipping, fee, tax) is
 * excluded; once marked, the mark wins. Never retypes a line by name.
 */
export function isProductUseLine(line: ProductUseInput, markedKind?: LineKind | null): boolean {
  if (line.voided) return false;
  if (line.documentKind === "NEGATIVE_UNKNOWN" || line.documentKind === "CREDIT_MEMO") return false;
  if (line.total === null || line.total === 0) return false;
  if (line.quantity !== null && line.quantity < 0) return false;
  if (markedKind) return markedKind === "PRODUCT" && line.kind === "PRODUCT";
  if (line.kind !== "PRODUCT") return false;
  const name = line.itemName ?? "";
  return !(SHIPPING_WORD.test(name) || FEE_WORD.test(name) || TAX_WORD.test(name));
}
