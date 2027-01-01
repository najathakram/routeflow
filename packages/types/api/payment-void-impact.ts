/**
 * W-1899 (panel decision 2026-12-10): what a staff void of a confirmed payment does to the credit its receipt kept.
 * One shape for the read (`GET /invoices/:id/payments/:paymentId/void-impact`) and for what the void reports it did, so
 * the dialog that asks and the result that answers use the same words. Web only for now (mobile is parked).
 */

/** The reasons a client may send with a staff void. Nothing else is accepted. */
export const PAYMENT_VOID_CLIENT_REASON_VALUES = ["STAFF_VOID", "MISAPPLIED"] as const;
export type PaymentVoidClientReason = (typeof PAYMENT_VOID_CLIENT_REASON_VALUES)[number];

/** One live use of the kept credit: the invoice it paid and what a STAFF_VOID would reopen. */
export interface PaymentVoidImpactUse {
  paymentId: string;
  invoiceId: string;
  invoiceNumber: string | null;
  amount: number;
  /** On a WRITTEN_OFF invoice: left in place and listed, never reopened. */
  writtenOff: boolean;
}

/** One leg of the receipt (a row of the clicked row's group), for pre-filling "record the receipt again". */
export interface PaymentVoidImpactLeg {
  paymentId: string;
  invoiceId: string;
  invoiceNumber: string | null;
  amount: number;
}

export interface PaymentVoidImpact {
  /** True when the row is confirmed and its receipt kept credit: the void needs a reason. */
  reasonRequired: boolean;
  useCount: number;
  /** Distinct invoices a STAFF_VOID would reopen (written-off ones excluded). */
  invoiceCount: number;
  uses: PaymentVoidImpactUse[];
  /** The credit kept, summed over the receipt's live advances, and what is still unspent. */
  credit: number;
  unspent: number;
  /** Credit already paid back to the customer (its paid refunds): the undo bills it. Absent when none. */
  paidOut?: number;
  /** With `paidOut`: false when this customer can't be billed, so the undo bills nothing. */
  paidOutBillable?: boolean;
  receiptLegs: PaymentVoidImpactLeg[];
  /** More uses than a STAFF_VOID can undo in one step. */
  tooWide: boolean;
  /** Each kept advance's balance equals its amount less its live uses and its paid refunds. */
  reconciled: boolean;
  maxUses: number;
}

/** W-3415: kept credit paid back before its check bounced or its payment was voided. `invoice` null: nobody can bill it. */
export interface PaidBackCredit {
  amount: number;
  invoice: { id: string; invoiceNumber: string } | null;
}

/** What a staff void reports when it undid kept credit. */
export interface PaymentVoidUndoResult {
  voidedUseIds: string[];
  /** Uses on a WRITTEN_OFF invoice, left in place. */
  skippedUseIds: string[];
  reversedAdvanceIds: string[];
  /** Absent when nothing was paid back. */
  paidBack?: PaidBackCredit;
}
