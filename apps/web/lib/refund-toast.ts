import { refundCreditAppliedLine } from "@routeflow/types/refund-credit-copy";
import type { ProcessRefundResult } from "@/lib/api/returns";
import { formatMoney } from "@/lib/format";

/**
 * B959: what the refund-success toast says. An item that was NOT billed on the order got no refund and is named (never a silent
 * $0); a credit note is claimed only when one was actually minted.
 * B1458 (SA-C W-1447 §A): when nothing at all was refunded (a truck return of never-delivered pieces), the title says so and the
 * description is the per-item line(s), never "Refunded, but not every item". One credit vocabulary: "Credit issued".
 * SA-1553 r1 (row 28): when the credit was applied to the return's own invoice, the description says where it went (SA-C's words,
 * one copy in @routeflow/types); when nothing was applied, today's text.
 */
export function refundSuccessToast(
  method: "CREDIT_NOTE" | "EXTERNAL_REFUND",
  res: Pick<ProcessRefundResult, "unbilledItems" | "refundAmount" | "creditApplied" | "notPaid"> & {
    creditNoteId?: string | null;
  },
): { title: string; description: string } {
  const unbilled = res?.unbilledItems ?? [];
  const minted = method === "CREDIT_NOTE" && !!res?.creditNoteId;
  const nothingRefunded =
    unbilled.length > 0 && !minted && res?.refundAmount != null && Number(res.refundAmount) === 0;
  if (nothingRefunded) {
    return { title: "Nothing to refund", description: unbilled.map((u) => u.message).join(" ") };
  }
  const applied = minted ? refundCreditAppliedLine(res.creditApplied, formatMoney) : null;
  return {
    title:
      unbilled.length > 0
        ? "Refunded, but not every item"
        : method === "CREDIT_NOTE"
          ? "Credit issued"
          : "Refund recorded",
    description: [
      applied ??
        (minted
          ? "A credit memo was issued to the customer."
          : method === "CREDIT_NOTE"
            ? "No credit memo was needed."
            : res?.refundAmount == null
              ? "The return has been marked as refunded."
              : `${formatMoney(res.refundAmount)} was returned to the customer.`),
      ...(res?.notPaid
        ? [
            `${formatMoney(res.notPaid)} of this return was not paid: less was left to give back on this sale.`,
          ]
        : []),
      ...unbilled.map((u) => u.message),
    ].join(" "),
  };
}
