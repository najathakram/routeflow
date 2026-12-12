/**
 * B1659 (SA chair N3): the order edit saved, but the order's invoice could not be brought along (PR-A, #5042's
 * `withEditNotices` / `InvoiceOutOfStep`). The edit response carries `invoiceOutOfStep` then, and the order screen says so
 * instead of a plain success. One shared shape: web (and later mobile) import it, never redeclare it.
 */
export type InvoiceOutOfStepReason =
  "UNLINKED_LINE" | "SHARED_LINE" | "COUNT_MISMATCH" | "RESYNC_BAILED";

export interface InvoiceOutOfStep {
  invoiceId: string;
  reason: InvoiceOutOfStepReason;
}

/**
 * W-1763: the edit restated an invoice that had already gone out (SENT, PARTIAL, PAID...), so the customer still holds the
 * earlier figures. Stored totals before and after; nothing is sent from the edit, staff choose to resend.
 */
export interface InvoiceRestated {
  invoiceId: string;
  invoiceNumber: string | null;
  fromStatus: string;
  toStatus: string;
  totalBefore: number;
  totalAfter: number;
  /** W-1900: the part of an already-paid invoice this edit moved to customer credit; absent when none. */
  creditCreated?: number;
}

/** W-1900: why a cut that would leave an invoice paid past its new total is still refused (the first that applies). */
export const EXCESS_HOLD_VALUES = [
  "ALREADY_OVERPAID",
  "CREDIT_ON_ORDER",
  "WALK_IN",
  "PAYMENT_ON_RUN_OR_TILL",
  "UNCONFIRMED",
  "WHOLE_PAYMENT",
] as const;
export type ExcessHold = (typeof EXCESS_HOLD_VALUES)[number];

/** W-1900: one sentence per hold, each naming one next action ("credit memo", never "credit note"). */
export const EXCESS_HOLD_SENTENCES: Record<ExcessHold, string> = {
  ALREADY_OVERPAID:
    "This invoice is already paid more than it costs. Record a refund or credit memo for the difference, then make this change.",
  CREDIT_ON_ORDER:
    "A credit memo or return already stands on this order. Void it, or record a return for the rest, then make this change.",
  WALK_IN: "Walk-in customers cannot hold credit. Record a refund for the difference instead.",
  PAYMENT_ON_RUN_OR_TILL:
    "This invoice was paid in cash or by check on a delivery run or at the till. Record a return instead of cutting the order.",
  UNCONFIRMED:
    "This invoice is paid by a check that has not cleared. Mark the check cleared, then make this change.",
  WHOLE_PAYMENT:
    "The cut is larger than any one payment on this invoice. Void the payment, then make this change.",
};

/** The part of an order-edit response the screens read for this; absent or null on an edit that kept its invoice in step. */
export interface OrderEditInvoiceOutOfStep {
  invoiceOutOfStep?: InvoiceOutOfStep | null;
  /** W-1763: present (non-empty) only when the edit changed the total of an issued invoice. */
  invoicesRestated?: InvoiceRestated[] | null;
}
