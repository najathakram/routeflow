/**
 * R6a: which lines of the invoice PDF's totals block print, decided in one pure place (the template is jest-mocked wholesale).
 * A switch hides LINES only, never a figure: the balance, paid, credit and advance values are computed before this and are
 * untouched. Credit issued / Advance applied never hide. Both switches off (absent) = today's output exactly.
 * Owner 2026-11-18 (box 02:22Z 11-19): Paid off also hides the stamp of a settled invoice (paymentState PAID; a part-paid one prints its non-payment words) and the "Paid: {date}" line;
 * every other stamp stays, since it says nothing about payment.
 */
export function pdfTotalsVisibility(x: {
  hideAmountPaid?: boolean | null;
  hideBalanceDue?: boolean | null;
  status?: string | null;
  /** The payment state the server's figures give (`pdfPaymentState`); absent = the stored status. */
  paymentState?: string | null;
  totalPaid: number;
  paymentCount: number;
}) {
  const state = x.paymentState ?? x.status;
  return {
    /** The Amount Paid switch, read here and nowhere else: the badge takes it as `!paymentFact`. */
    paymentFact: !x.hideAmountPaid,
    amountPaidRow: !x.hideAmountPaid && x.totalPaid > 0,
    balanceDueRow: !x.hideBalanceDue,
    paymentHistory: !x.hideAmountPaid && x.paymentCount > 0,
    // W-1470 PR-B: only a settled invoice's stamp goes (it would state a payment fact); a part-paid or unpaid one prints
    // its non-payment words (invoice-pdf-status.ts), whatever the stored status.
    statusBadge: !(x.hideAmountPaid && state === "PAID"),
    paidDate: !x.hideAmountPaid,
  };
}
