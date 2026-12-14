/**
 * SA-1552 PR5: one refund of a credit (an advance or a credit memo) as a history line. One line per refund (owner Q4).
 * Only PAID and CANCELLED rows are listed: a payout is paid at once (owner Q1/Q2), so nothing waits or is rejected.
 * `by` is the staff user's name and is absent on every customer-facing read.
 */
export interface RefundHistoryLine {
  id: string;
  status: "PAID" | "CANCELLED";
  amount: number;
  /** the payment method it left by; null only on a return refund of unknown tender */
  tender: string | null;
  reference: string | null;
  /** the instant it was paid (or cancelled); print it in the business's time zone */
  at: string;
  by?: string | null;
}
