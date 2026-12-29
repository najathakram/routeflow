/**
 * SA-1553 r1 (W-1494, row 28): SA-C's refund-toast words for a STANDARD return whose store credit was applied to its own
 * source invoice, shared by web (`lib/refund-toast.ts`) and mobile (`lib/standard-refund.ts`) so the two cannot drift. Pure.
 * A subpath module (the mobile jest stubs the package root), same as plan-pick-copy.
 */
import { CREDIT_WORDS } from "./api/credit-words";
import type { RefundCreditApplied } from "./api/returns";

/**
 * SA-C's words for the refund toast (SA-1553 r1, row 28), one copy for web and mobile. The "kept" figure is the server's
 * `creditApplied.kept` (W-1575 D: the note's own credit left after the apply), never worked out here from the refund amount;
 * `money` formats an amount. Null when nothing was applied: the caller keeps today's text.
 * - all applied: "Applied to invoice {number}. It now owes {balance}."
 * - part applied: "{applied} applied to invoice {number}. {kept} kept as credit."
 */
export function refundCreditAppliedLine(
  creditApplied: RefundCreditApplied | null | undefined,
  money: (amount: number) => string,
): string | null {
  if (!creditApplied || !(creditApplied.applied > 0)) return null;
  const { invoiceNumber, applied, balanceDue, kept, several } = creditApplied;
  const to = `${several ? "invoices" : "invoice"} ${invoiceNumber}`;
  if (kept > 0)
    return `${money(applied)} applied to ${to}. ${money(kept)} ${CREDIT_WORDS.kept.toLowerCase()}.`;
  return `Applied to ${to}. ${several ? "Together they owe" : "It now owes"} ${money(balanceDue)}.`;
}
