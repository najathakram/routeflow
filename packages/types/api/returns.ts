// ─── Returns / credit notes (wave E / imp-10b) ──────────────────────────────────

import type { ReturnReason } from "./enums";
import { CREDIT_WORDS } from "./credit-words";

/** Superset of both apps' optional fields: web has `notes`, mobile has `reason`
 *  (both apps already carry `restock`). */
export interface CreateReturnItemDto {
  productId: string;
  qty: number;
  notes?: string;
  /** Optional per-item reason (defaults to the return's top-level reason server-side). */
  reason?: ReturnReason;
  /** Whether to add the returned qty back to stock on receive (defaults from the reason). */
  restock?: boolean;
  /** Free-form condition note captured at intake (e.g. "DAMAGED_BOX"). */
  condition?: string;
  /**
   * SA-1042 B9b: the ORDER LINE this item returns. With it the item is a LINE item: it is capped on that line and credited
   * at that line's own price. Without it the item is POOLED (every line of the product), exactly as before. The wire names a
   * line, never a unit (SA-158 (a)).
   */
  orderItemId?: string;
  /**
   * A line item counted in the line's OWN unit: `boxes` of it plus loose `pieces` (so "1 Case" is `boxes: 1`). Accepted only
   * on a line that stores a split or is a factor-1 unit; any other line takes `qty` in its own unit. Never with `qty`.
   */
  boxes?: number;
  pieces?: number;
}

/**
 * SA-1042 B9c: a LINE item as the web form sends it: the order line and the count in that line's own unit, either `qty` (a
 * box-unaware line) or `boxes` and `pieces` (a split or factor-1 unit line), never both. The server converts, caps and prices.
 */
export type CreateReturnLineItemDto = Omit<
  CreateReturnItemDto,
  "qty" | "orderItemId" | "boxes" | "pieces"
> & {
  orderItemId: string;
} & (
    { qty: number; boxes?: never; pieces?: never } | { qty?: never; boxes: number; pieces?: number }
  );

/**
 * B959: a returned item that was NOT billed on the order, so it got no refund (a mixed return still refunds the billed part).
 * `processRefund` returns these as `unbilledItems`, each with a readable `message`, so a refund is never a silent $0.
 */
export interface UnbilledReturnItem {
  productId: string;
  name: string;
  qty: number;
  message: string;
}

/**
 * SA-1553 r1 (W-1494, row 28): what a STANDARD return's store-credit refund applied to its own source invoice. `processRefund`
 * returns it as `creditApplied`, null when nothing was applied (a paid, void, draft or missing source, or the apply refused).
 * `applied` is the credit that lowered the invoice; `balanceDue` is what that invoice still owes after it. Money, rounded.
 */
export interface RefundCreditApplied {
  invoiceNumber: string;
  applied: number;
  balanceDue: number;
}

/**
 * SA-C's words for the refund toast (SA-1553 r1, row 28), one copy for web and mobile. `kept` is the credit left over after the
 * apply (the note less `applied`, rounded by the caller with roundMoney); `money` formats an amount. Null when nothing was
 * applied: the caller keeps today's text.
 * - all applied: "Applied to invoice {number}. It now owes {balance}."
 * - part applied: "{applied} applied to invoice {number}. {kept} kept as credit."
 */
export function refundCreditAppliedLine(
  creditApplied: RefundCreditApplied | null | undefined,
  kept: number,
  money: (amount: number) => string,
): string | null {
  if (!creditApplied || !(creditApplied.applied > 0)) return null;
  const { invoiceNumber, applied, balanceDue } = creditApplied;
  if (kept > 0)
    return `${money(applied)} applied to invoice ${invoiceNumber}. ${money(kept)} ${CREDIT_WORDS.kept.toLowerCase()}.`;
  return `Applied to invoice ${invoiceNumber}. It now owes ${money(balanceDue)}.`;
}
