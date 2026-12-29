import { refundCreditAppliedLine } from "@routeflow/types/refund-credit-copy";
import type { ProcessRefundResult } from "@/lib/api/returns";
import { roundMoney } from "@routeflow/pricing";
import { formatMoney } from "@/lib/format";

/** W-3198: "$16.13 in cash, $10.78 as credit", for one press that gave both: the credit can pay an open sale first. */
export const cashAndCredit = (cash: number, total: number): string =>
  cash < total
    ? `${formatMoney(cash)} in cash, ${formatMoney(roundMoney(total - cash))} as credit`
    : `${formatMoney(cash)} in cash`;

/**
 * B959: what the refund-success toast says. An item that was NOT billed on the order got no refund and is named (never a silent
 * $0); a credit note is claimed only when one was actually minted.
 * B1458 (SA-C W-1447 §A): when nothing at all was refunded (a truck return of never-delivered pieces), the title says so and the
 * description is the per-item line(s), never "Refunded, but not every item". One credit vocabulary: "Credit issued".
 * SA-1553 r1 (row 28): when the credit was applied to the return's own invoice, the description says where it went (SA-C's words,
 * one copy in @routeflow/types); when nothing was applied, today's text.
 * W-3198: the title names the amount that was saved; a return that closed at 0.00 says nothing was left to give back.
 */
const PAID_BY = { CASH: " in cash", CARD: " by card", CHECK: " by check" };
export function refundSuccessToast(
  asked: "CREDIT_NOTE" | "EXTERNAL_REFUND",
  res: Pick<
    ProcessRefundResult,
    "unbilledItems" | "refundAmount" | "refundTender" | "creditApplied" | "cashPaid"
  > & {
    creditNoteId?: string | null;
  },
): { title: string; description: string } {
  const unbilled = res?.unbilledItems ?? [];
  const cash = asked === "EXTERNAL_REFUND" ? res?.cashPaid : undefined; // less cash than the refund: a credit memo carries it
  const method = cash == null ? asked : "CREDIT_NOTE";
  const minted = method === "CREDIT_NOTE" && !!res?.creditNoteId;
  const saved = res?.refundAmount == null ? null : Number(res.refundAmount);
  if (!minted && saved === 0) {
    const why = unbilled.map((u) => u.message).join(" ");
    return { title: "Nothing to refund", description: why || "The return is closed at $0.00." };
  }
  const amount = saved == null ? "" : `: ${cash ? cashAndCredit(cash, saved) : formatMoney(saved)}`;
  const applied = minted ? refundCreditAppliedLine(res.creditApplied, formatMoney) : null;
  return {
    title:
      unbilled.length > 0
        ? "Refunded, but not every item"
        : method === "CREDIT_NOTE" && !cash
          ? `Credit issued${amount}`
          : `Refund recorded${amount}${amount && res.refundTender ? PAID_BY[res.refundTender] : ""}`,
    description: [
      ...(cash === 0 ? ["No cash was recorded, so don't hand any over."] : []),
      applied ??
        (minted
          ? "A credit memo was issued to the customer."
          : method === "CREDIT_NOTE"
            ? "No credit memo was needed."
            : "The return has been marked as refunded."),
      ...unbilled.map((u) => u.message),
    ].join(" "),
  };
}
