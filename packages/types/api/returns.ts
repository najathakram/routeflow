// ─── Returns / credit notes (wave E / imp-10b) ──────────────────────────────────

import type { ReturnReason } from "./enums";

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
   * line, never a unit (SA-158 (a)), except for a product with no live line (below).
   */
  orderItemId?: string;
  /**
   * A line item counted in the line's OWN unit: `boxes` of it plus loose `pieces` (so "1 Case" is `boxes: 1`). Accepted only
   * on a line that stores a split or is a factor-1 unit; any other line takes `qty` in its own unit. Never with `qty`.
   */
  boxes?: number;
  pieces?: number;
  /**
   * B1531b (amends SA-158 (a) in this one place): a pooled item of a product with NO live line on the order (dropped from the
   * draft) counts `qty` in pieces and must say so; without it the server answers 409 `RETURN_UNIT_REQUIRED`. Sent for a
   * product that has a live line it is the same 409.
   */
  unit?: "PIECES";
}

/** B1531b: why a product with no live line cannot come back on a return here (its row is shown disabled with the reason). */
export type ReturnableUnresolvedReason = "NO_STOCK_RECORD" | "UNIT_NOT_STORED";

/**
 * B1531b: one row of `GET /returns/returnable?orderId=` (staff only): a product of the order with NO live line, the pieces
 * that may still come back (booked out by the order, less prior returns, less pieces charged on a creditable invoice), and
 * its cancelled line's own pack, the only one a client may convert with. `returnablePieces` is 0 when `unresolvedReason` is set.
 */
export interface ReturnableProduct {
  productId: string;
  name: string;
  returnablePieces: number;
  packSnapshot: { unitsPerBox: number | null; unitLabel: string | null };
  unresolvedReason: ReturnableUnresolvedReason | null;
}

/**
 * W-3365: one change that took delivered pieces of a product off a sale and put stock back, and when (staff reads: the order,
 * the return's quote and the return). The only figure is `line`, what the order's line counts as delivered now: no record
 * says which pieces came back.
 */
export interface PutBackLine {
  orderId: string;
  productId: string;
  cutAt: string;
  line: {
    unitLabel: string | null;
    unitsPerBox: number | null;
    boxes: number | null;
    pieces: number | null;
    qty: number;
  };
}

/**
 * SA-1042 B9c: a LINE item as the web form sends it: the order line and the count in that line's own unit, either `qty` (a
 * box-unaware line) or `boxes` and `pieces` (a split or factor-1 unit line), never both. The server converts, caps and prices.
 */
export type CreateReturnLineItemDto = Omit<
  CreateReturnItemDto,
  "qty" | "orderItemId" | "boxes" | "pieces" | "unit"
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
 * W-1575 D: `kept` is the note's own credit left after the apply (amount less amountUsed, read on the server), the figure the
 * toast says was "kept as credit"; clients never work it out from the refund amount.
 */
export interface RefundCreditApplied {
  invoiceNumber: string;
  applied: number;
  balanceDue: number;
  kept: number;
}
