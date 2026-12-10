import type { LegacySalesDocumentKindValue } from "@routeflow/types";
import type { LineKind } from "./adapters/canonical";
import { FEE_WORD, SHIPPING_WORD, TAX_WORD } from "./adapters/classify-line";

export interface ProductUseInput {
  kind: LineKind;
  itemName: string | null;
  description: string | null;
  quantity: number | null;
  total: number | null;
  /** The document is a void QuickBooks marked (listed, not stored). */
  voided: boolean;
  documentKind: LegacySalesDocumentKindValue;
}

/** Credit documents (Q6): uses skip them. Typed on the shared enum so a new kind is a compile error. */
const CREDIT_DOCUMENT_KINDS: Record<LegacySalesDocumentKindValue, boolean> = {
  INVOICE: false,
  SALES_RECEIPT: false,
  CREDIT_MEMO: true,
  REFUND_RECEIPT: true,
  NEGATIVE_UNKNOWN: true,
  // W-1437 PR-8: a payment document carries no product lines; uses skip it like a credit.
  PAYMENT: true,
};

/** OD-4: the ONE word set that holds an unmarked item out of product uses (review screen and the predicate below). */
export function hasExclusionWord(name: string): boolean {
  return SHIPPING_WORD.test(name) || FEE_WORD.test(name) || TAX_WORD.test(name);
}

/**
 * The ONE predicate for "this line counts as a product use" (hint, reorder, product reports).
 * OD-4: until an item's kind is marked at review, a word-list hit (shipping, fee, tax) is
 * excluded; once marked, the mark wins. Never retypes a line by name.
 */
export function isProductUseLine(line: ProductUseInput, markedKind?: LineKind | null): boolean {
  if (line.voided) return false;
  if (CREDIT_DOCUMENT_KINDS[line.documentKind]) return false;
  if (line.total === null || line.total === 0) return false;
  if (line.quantity !== null && line.quantity < 0) return false;
  const name = line.itemName ?? "";
  if (markedKind) {
    // OD-4: the mark wins, even over a kind OTHER that only a tax word set (never over void/credit).
    const taxOnly = line.kind === "OTHER" && TAX_WORD.test(name);
    return markedKind === "PRODUCT" && (line.kind === "PRODUCT" || taxOnly);
  }
  if (line.kind !== "PRODUCT") return false;
  return !hasExclusionWord(name);
}
