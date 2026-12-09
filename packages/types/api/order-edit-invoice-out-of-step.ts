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
}

/** The part of an order-edit response the screens read for this; absent or null on an edit that kept its invoice in step. */
export interface OrderEditInvoiceOutOfStep {
  invoiceOutOfStep?: InvoiceOutOfStep | null;
  /** W-1763: present (non-empty) only when the edit changed the total or status of an issued invoice. */
  invoicesRestated?: InvoiceRestated[] | null;
}
