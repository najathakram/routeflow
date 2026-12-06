import { BadRequestException } from "@nestjs/common";
import { billableQtyFromBasis, type DeliveredBasis } from "../invoices/delivered-basis-by-line";

/**
 * SA-1514 (Amendment 3) R1 + SA-1520 (Amendment 4) M-1: the ONE corrected delivered figure, D', of a CORRECT line. Every
 * basis (NONE, OFFICE and, in PR-1c, ROUTE) reads this function, so the column, the evidence rows and the stock settle never
 * disagree.
 *
 * First match wins:
 *  0. a take-off (the line struck) delivers 0.
 *  1. the entry's `deliveredTo`, when sent (SA-1533 (s): PR-1a's DTO accepts 0 only, on a take-off only; PR-1c-server
 *     widens it, and this function already honours any figure). In the line's own unit; above the final quantity it is a 400.
 *  2. a line that was fully delivered (held delivered >= held qty) stays fully delivered. B1590: its kept pieces (the
 *     stored column above the held qty, `bookedDelivered`) stay delivered too: a cut is D' = final qty + surplus, a raise
 *     or the same qty is D' = max(final qty, held qty + surplus). With no surplus that is D' = final qty, as before.
 *  3. otherwise D' = min(final qty, held delivered) (A2's rule): a short line is not raised to the quantity.
 *
 * "Held delivered" is `heldDeliveredFor`: the BILLING helper's figure (`billableQtyFromBasis`), so the rule chosen never
 * disagrees with what the invoice bills (a legacy row-less line reads fully delivered). B1590: only the surplus above the
 * held quantity is measured on the stored column, the figure `bookedTerms` books, so the stock settle moves by the cut only.
 */
export interface CorrectedDeliveredHeld {
  /** The held line's delivered figure as billing reads it (`heldDeliveredFor`). */
  deliveredQty?: unknown;
  /** The held line's quantity; absent reads as "not known": rule 2 does not apply. */
  qty?: unknown;
  /** B1590: the held line's STORED delivered column (what `bookedTerms` books); absent or null reads as the held qty. */
  bookedDelivered?: unknown;
}

export interface CorrectedDeliveredEntry {
  /** The line's FINAL stored quantity, in its own unit. */
  finalQty: number;
  /** The edit takes the line off (CANCELLED now, live before). */
  struck: boolean;
  /** The admin's explicit delivered figure (PR-1c's DTO field). */
  deliveredTo?: number | null;
}

const EPS = 0.0005;
export const DELIVERED_OVER_QTY_MESSAGE = "Delivered can't be more than the quantity.";

/** M-1 / R-222 LOW 8: what the invoice bills for the held line, the ONE figure the correction starts from. */
export function heldDeliveredFor(
  line: { id: string; qty: unknown },
  basis: DeliveredBasis,
): number {
  return billableQtyFromBasis(line, basis);
}

export function correctedDeliveredFor(
  held: CorrectedDeliveredHeld,
  entry: CorrectedDeliveredEntry,
  _floor = 0,
): number {
  if (entry.struck) return 0;
  if (entry.deliveredTo != null) {
    if (entry.deliveredTo > entry.finalQty + EPS)
      throw new BadRequestException(DELIVERED_OVER_QTY_MESSAGE);
    return Math.max(0, entry.deliveredTo);
  }
  const heldD = Number(held.deliveredQty ?? 0);
  if (held.qty != null && heldD >= Number(held.qty) - EPS) {
    const q = Number(held.qty);
    const surplus = Math.max(0, Number(held.bookedDelivered ?? q) - q);
    return entry.finalQty < q - EPS
      ? entry.finalQty + surplus
      : Math.max(entry.finalQty, q + surplus);
  }
  return Math.min(heldD, entry.finalQty);
}
