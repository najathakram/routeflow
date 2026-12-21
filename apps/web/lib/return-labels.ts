import type { ReturnReason } from "@/lib/api/returns";

export const REASON_LABELS: Record<ReturnReason, string> = {
  DAMAGED: "Damaged",
  WRONG_ITEM: "Wrong Item",
  EXCESS_ORDER: "Excess / Overdelivery",
  CUSTOMER_REFUSED: "Customer Refused",
  QUALITY_ISSUE: "Quality Issue",
};

/** W21b: label a REFUNDED return by how it was resolved: a store-credit resolution (a credit note, or refundMethod
 *  CREDIT_NOTE) reads "Credit"; a cash/card/check refund (refundMethod EXTERNAL_REFUND) keeps "Refunded". */
export function resolutionLabel(ret: {
  status: string;
  refundMethod?: string | null;
  creditNoteId?: string | null;
}): string | undefined {
  if (ret.status !== "REFUNDED" || ret.refundMethod === "EXTERNAL_REFUND") return undefined;
  return ret.refundMethod === "CREDIT_NOTE" || ret.creditNoteId ? "Credit" : undefined;
}
