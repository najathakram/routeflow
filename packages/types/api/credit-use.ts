/** W-1473 U1: one use of a credit (an advance or a credit memo) on an invoice. UNDONE = staff voided it; the money came back. */
export interface CreditUseLine {
  id: string;
  invoiceId: string;
  invoiceNumber: string | null;
  amount: number;
  status: "LIVE" | "UNDONE";
  /** the instant of the use; print it in the business's time zone */
  at: string;
}
