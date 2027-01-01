import { API_ERROR_CODES, type UpdateFromOrderRefusal } from "@routeflow/types";

/**
 * B1659 PR-C2: the fixed words for "Update from order" refusals (B980: never the server's text). The sheet pairs each
 * with a control for the server's `nextStep` (beta O-09); the toast fallback uses the same words.
 */
export const UFO_REASON_COPY: Record<UpdateFromOrderRefusal, string> = {
  PAYMENT:
    "A payment is recorded on this invoice, so it can't be updated from the order. Open the payment, void or move it, then update the invoice again.",
  NOT_DRAFT: "This invoice was already issued, so it can't be updated from the order.",
  NO_ORDER: "This invoice has no order to update from.",
  BATCH: "This invoice covers a delivery batch, so it can't be updated from one order.",
  GROUP: "This invoice is one of a group, so it can't be updated from one order.",
  CITED:
    "A credit memo or return names a line on this invoice, so it can't be updated from the order.",
  CREDITED_TOTAL:
    "This update would lower an invoice that already has a credit memo. Void the credit memo first, or leave the invoice as it is.",
  WRITTEN_OFF:
    "Another invoice for this order was written off, so this one can't be updated from it. Take the write-off back on that invoice first.",
  UNLINKED_ELSEWHERE:
    "Another invoice for this order has a line that matches none of the order's lines, so this one can't be updated yet. Open that invoice and fix that line first.",
};
/** units_v1: the rewrite gate (409 UNIT_AWARE_LINE) on the preview or the apply. */
export const UFO_UNIT_AWARE_COPY =
  "This invoice has lines sold in a unit that Update from order can't handle yet. Change those lines on the invoice.";
export const UFO_STALE_COPY = "This invoice or order changed. Check the lines again.";
export const UFO_CHOICE_MISSING_COPY = "Choose for every line first, then update the invoice.";
/** A refusal this web does not know (a newer server's reason, or a dry run's NOT_ALLOWED): never "already sent". */
export const UFO_NOT_ALLOWED_COPY = "This invoice can't be updated from the order right now.";
/** The dry run's wouldRefuse words (R-1544 notes 5 and 10): what the real save would answer, said plainly. */
export const UFO_DRY_CHOICE_MISSING_COPY =
  "Choose Keep or Use order for every line to see the new total.";
export const UFO_DRY_STILL_OUT_OF_STEP_COPY =
  "These choices still leave the invoice out of step with the order. Change a choice, or close and edit the order.";

/**
 * R-1544 note 11: a refused edit whose plan is only MATCH rows and a hand-added fee, with the server saying in step. "Already
 * matches" would contradict the refusal; the fee is the thing order changes can't reach.
 */
export const UFO_FEE_ONLY_COPY =
  "This invoice has a charge added by hand that order changes can't update. Change the invoice itself.";

/** Toast words for the three codes (C2-8); null for any other code. */
export function updateFromOrderCopy(code: string, reason: unknown): string | null {
  if (code === API_ERROR_CODES.UPDATE_FROM_ORDER_STALE) return UFO_STALE_COPY;
  if (code === API_ERROR_CODES.UPDATE_FROM_ORDER_CHOICE_MISSING) return UFO_CHOICE_MISSING_COPY;
  if (code !== API_ERROR_CODES.UPDATE_FROM_ORDER_NOT_ALLOWED) return null;
  return UFO_REASON_COPY[reason as UpdateFromOrderRefusal] ?? UFO_NOT_ALLOWED_COPY;
}
