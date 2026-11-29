import type { ProcessRefundResult } from "@/lib/api/returns";

/**
 * B959: what the refund-success toast says. An item that was NOT billed on the order got no refund and is named (never a silent
 * $0); a credit note is claimed only when one was actually minted.
 * B1458 (SA-C W-1447 §A): when nothing at all was refunded (a truck return of never-delivered pieces), the title says so and the
 * description is the per-item line(s), never "Refunded, but not every item". One credit vocabulary: "Credit issued".
 */
export function refundSuccessToast(
  method: "CREDIT_NOTE" | "EXTERNAL_REFUND",
  res: Pick<ProcessRefundResult, "unbilledItems" | "refundAmount"> & {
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
  return {
    title:
      unbilled.length > 0
        ? "Refunded, but not every item"
        : method === "CREDIT_NOTE"
          ? "Credit issued"
          : "Refund recorded",
    description: [
      minted
        ? "A credit note has been minted for the customer."
        : method === "CREDIT_NOTE"
          ? "No credit note was needed."
          : "The return has been marked as refunded.",
      ...unbilled.map((u) => u.message),
    ].join(" "),
  };
}
