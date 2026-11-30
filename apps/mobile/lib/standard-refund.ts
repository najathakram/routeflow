/**
 * SA-740r2 item 4 (mobile mirrors web): the optional TENDER of a STANDARD return's recorded refund (EXTERNAL_REFUND), stored by the
 * server in `Return.refundTender` (CARD is CREDIT_CARD there). Optional until the mobile build that sends it is the minimum: a
 * refund with no tender stores null and the day's `tenderKnown` stays false. Store credit has no tender (the server 400s one).
 * Pure so the request shape and the choice are pinned without a navigator.
 */
import { formatReceiptMoney, roundMoney } from "@routeflow/pricing";
import type { InlineRefundTender } from "@routeflow/types";
import { refundCreditAppliedLine } from "@routeflow/types/refund-credit-copy";
import type { RefundMethod, RefundReturnDto, RefundReturnResult } from "./api/returns";

export const STANDARD_REFUND_TENDERS: ReadonlyArray<{ value: InlineRefundTender; label: string }> =
  [
    { value: "CASH", label: "Cash" },
    { value: "CARD", label: "Card" },
    { value: "CHECK", label: "Check" },
  ];

/** The POST /returns/:id/refund body: a tender rides only with a recorded refund, and only when one was chosen. */
export function resolveReturnRequest(
  id: string,
  method: RefundMethod,
  tender?: InlineRefundTender,
): RefundReturnDto {
  return { id, method, ...(method === "EXTERNAL_REFUND" && tender ? { tender } : {}) };
}

export interface ChoiceAction {
  label: string;
  style?: "default" | "cancel" | "destructive";
  onPress?: () => void;
}

/** The "Refund by" action sheet: Cash / Card / Check, "Not recorded" (no tender), Cancel. */
export function refundTenderChoiceActions(
  pick: (tender: InlineRefundTender | undefined) => void,
): ChoiceAction[] {
  return [
    ...STANDARD_REFUND_TENDERS.map((t) => ({
      label: t.label,
      style: "default" as const,
      onPress: () => pick(t.value),
    })),
    { label: "Not recorded", style: "default" as const, onPress: () => pick(undefined) },
    { label: "Cancel", style: "cancel" as const },
  ];
}

/**
 * SA-1553 r1 (row 28, mobile mirrors web refundSuccessToast): the toast after a STANDARD refund. When the store credit was applied
 * to the return's own invoice it says where (SA-C's words, one copy in @routeflow/types); otherwise today's text.
 */
export function standardRefundSuccessMessage(
  method: RefundMethod,
  res?: Pick<RefundReturnResult, "refundAmount" | "creditApplied"> | null,
): string {
  if (method !== "CREDIT_NOTE") return "Refund recorded";
  const line = refundCreditAppliedLine(
    res?.creditApplied,
    roundMoney(Number(res?.refundAmount ?? 0) - Number(res?.creditApplied?.applied ?? 0)),
    formatReceiptMoney,
  );
  return line ? `Credit issued. ${line}` : "Store credit issued";
}
