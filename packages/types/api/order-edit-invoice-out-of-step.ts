/**
 * B1659 (SA chair N3): the order edit saved, but the order's invoice could not be brought along (PR-A, #5042's
 * `withEditNotices` / `InvoiceOutOfStep`). The edit response carries `invoiceOutOfStep` then, and the order screen says so
 * instead of a plain success. One shared shape: web (and later mobile) import it, never redeclare it.
 * OTHER_INVOICE_KEPT (W-2783): "Update from order" saved, but this other invoice's payment or credit can't move yet, so its
 * lines went back onto the order as they were billed.
 */
export type InvoiceOutOfStepReason =
  "UNLINKED_LINE" | "SHARED_LINE" | "COUNT_MISMATCH" | "RESYNC_BAILED" | "OTHER_INVOICE_KEPT";

export interface InvoiceOutOfStep {
  invoiceId: string;
  reason: InvoiceOutOfStepReason;
}

/**
 * W-1763: the edit restated an issued invoice (SENT, PARTIAL, PAID...). Stored totals before and after; nothing is sent
 * from the edit, staff choose to resend.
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
  /** W-2591: credit that was paying this invoice and went back to the customer's balance; absent when none. */
  creditReturned?: number;
  /** W-2591: the invoice went up and this much of the credit its own cuts had made paid for it; absent when none. */
  creditUsed?: number;
  /** W-2591: this much of a credit memo picked on the order paid what was still due on this invoice; absent when none. */
  memoUsed?: number;
  /** W-3650: true only when an email with it went out (`wasEmailed`), so the customer has the earlier one. Staff edits only. */
  emailed?: boolean;
}

/** W-1900: why a cut that would leave an invoice paid past its new total is still refused (the first that applies). */
export const EXCESS_HOLD_VALUES = [
  "CREDIT_ON_ORDER",
  "WALK_IN",
  "PAYMENT_ON_RUN_OR_TILL",
  "UNCONFIRMED",
] as const;
export type ExcessHold = (typeof EXCESS_HOLD_VALUES)[number];

/** W-1900: one sentence per hold, each naming one next action ("credit memo", never "credit note"). */
export const EXCESS_HOLD_SENTENCES: Record<ExcessHold, string> = {
  CREDIT_ON_ORDER:
    "A credit memo or return already stands on this order. Void it, or record a return for the rest, then make this change.",
  WALK_IN: "Walk-in customers cannot hold credit. Record a refund for the difference instead.",
  PAYMENT_ON_RUN_OR_TILL:
    "This invoice was paid in cash or by check on a delivery run or at the till. Record a return instead of cutting the order.",
  UNCONFIRMED:
    "This invoice is paid by a check that has not cleared. Mark the check cleared, then make this change.",
};

/**
 * W-3353: the answer to "The customer paid 100.00. The new total is 80.00.": CREDIT keeps the rest as credit, PAYMENT says
 * the payment was typed wrong. PAYMENT sends back the payment and both figures shown, CREDIT the credit shown; if one no longer
 * holds, nothing is saved. CREDIT without the amount (an older page) keeps whatever is over.
 */
export interface PaidCutChoice {
  answer: "CREDIT" | "PAYMENT";
  credit?: number;
  paymentId?: string;
  from?: number;
  to?: number;
}

/** W-3353: a sent answer no longer fits; the same question comes back with today's figures. */
export const PAYMENTS_CHANGED =
  "The payments on this invoice changed, so nothing was saved. Choose again.";

/** W-3353: what the person can choose: the credit, and the payment's correction or why its amount stays. */
export interface PaidCutChoices {
  credit: number;
  correctPayment?: { invoiceId: string; paymentId: string; from: number; to: number };
  whyNot?: string;
  /** Applied credit this save gives back whatever is chosen; absent when none. */
  creditReturned?: number;
  /** The answer just sent no longer fits: the page says `PAYMENTS_CHANGED`. */
  changed?: true;
}

/** The part of an order-edit response the screens read for this; absent or null on an edit that kept its invoice in step. */
export interface OrderEditInvoiceOutOfStep {
  invoiceOutOfStep?: InvoiceOutOfStep | null;
  /**
   * W-1763: present (non-empty) only when the edit changed the total of an issued invoice, or moved its money (W-2591).
   * W-3086: or changed a draft that did not match the order before the edit (`fromStatus` DRAFT).
   */
  invoicesRestated?: InvoiceRestated[] | null;
}
