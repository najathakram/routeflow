// W-1850 PR-1: moving a DRAFT, order-less invoice to another customer (POST /invoices/:id/change-customer). The request
// type, the refusal codes and their one-sentence copy live here so web now, and mobile later, read the same words and the
// same table; the API pins its own union to `INVOICE_CUSTOMER_MOVE_REFUSAL_VALUES` (invoice-customer-move.parity.spec.ts).

/** The body of POST /invoices/:id/change-customer. `expectedUpdatedAt` is the invoice token the editor holds (required). */
export interface ChangeInvoiceCustomerRequest {
  /** The customer to bill instead. */
  customerId: string;
  /** The invoice's `updatedAt` as the screen last read it; a different one is a 409 STALE and nothing is written. */
  expectedUpdatedAt: string;
  /** Optional, at most `MAX_INVOICE_CUSTOMER_MOVE_REASON` characters; stored on the audit row. */
  reason?: string;
  /** After a 409 RESTRICTION_WARNING for the new customer: the same acknowledgement every staff write resends. */
  restrictionOverrides?: Array<{ lineKey: string; reason: string }>;
  warningHash?: string;
}

export const MAX_INVOICE_CUSTOMER_MOVE_REASON = 500;

/**
 * Why a move is refused, in the order the server judges them (first hit wins, one code each). The 409/400 body is
 * `{ code: "INVOICE_CUSTOMER_MOVE_REFUSED", reason, message, nextStep }`; `reason` is one of these.
 */
export const INVOICE_CUSTOMER_MOVE_REFUSAL_VALUES = [
  "STALE",
  "NOT_DRAFT",
  "ORDER_LINKED",
  "DELIVERY_BATCH",
  "PAYMENT_RECORDED",
  "CREDIT_MEMO_LINKED",
  "OPEN_PAY_REQUEST",
  "LINKED_DOCUMENT",
  "COMMISSION_CLAIMED",
  "TARGET_INVALID",
  "TARGET_INACTIVE",
  "TOTALS_WOULD_CHANGE",
  "FILED_PERIOD",
] as const;
export type InvoiceCustomerMoveRefusal = (typeof INVOICE_CUSTOMER_MOVE_REFUSAL_VALUES)[number];

/** The step a refusal offers as a button, when one exists today. */
export type InvoiceCustomerMoveNextStep = "REVERT_TO_DRAFT" | "OPEN_ORDER" | "VOID_INVOICE";

/** One sentence per refusal, with the step to take. The server sends the same `message`; the client picks the button from `nextStep`. */
export const INVOICE_CUSTOMER_MOVE_COPY: Readonly<
  Record<
    InvoiceCustomerMoveRefusal,
    { message: string; nextStep: InvoiceCustomerMoveNextStep | null }
  >
> = {
  STALE: {
    message: "Someone changed this invoice since you opened it. Reload it and try again.",
    nextStep: null,
  },
  NOT_DRAFT: {
    message: "Only a draft invoice can change customer. Return it to draft first.",
    nextStep: "REVERT_TO_DRAFT",
  },
  ORDER_LINKED: {
    message:
      "This invoice belongs to an order. Cancel the order or void the invoice, then bill the right customer.",
    nextStep: "OPEN_ORDER",
  },
  DELIVERY_BATCH: {
    message:
      "This invoice is part of a delivery. Void it and create a new one for the right customer.",
    nextStep: "VOID_INVOICE",
  },
  PAYMENT_RECORDED: {
    message:
      "A payment or credit is recorded on this invoice. Void it and create a new one for the right customer.",
    nextStep: "VOID_INVOICE",
  },
  CREDIT_MEMO_LINKED: {
    message:
      "A credit memo is linked to this invoice. Void it and create a new one for the right customer.",
    nextStep: "VOID_INVOICE",
  },
  OPEN_PAY_REQUEST: {
    message:
      "A payment request is open for this customer. Let it finish or cancel it, then try again.",
    nextStep: null,
  },
  LINKED_DOCUMENT: {
    message:
      "This invoice is linked to another document. Void it and create a new one for the right customer.",
    nextStep: "VOID_INVOICE",
  },
  COMMISSION_CLAIMED: {
    message:
      "A sales commission on this invoice was already claimed. Void it and create a new one for the right customer.",
    nextStep: "VOID_INVOICE",
  },
  TARGET_INVALID: {
    message: "This customer can't be billed. Pick a different customer.",
    nextStep: null,
  },
  TARGET_INACTIVE: {
    message: "This customer is inactive. Pick an active customer.",
    nextStep: null,
  },
  TOTALS_WOULD_CHANGE: {
    message:
      "Moving this invoice would change what it bills (tax or currency). Void it and create a new one for this customer.",
    nextStep: "VOID_INVOICE",
  },
  FILED_PERIOD: {
    message:
      "This invoice has regulated sales in a filed period. Void it and record a new invoice for the right customer.",
    nextStep: "VOID_INVOICE",
  },
};

/** TARGET_INACTIVE with the customer's name (W-1909): the picker only offers active customers, so this is the race or a stale link. */
export function invoiceCustomerMoveInactiveMessage(name: string): string {
  return `${name} is inactive. Pick an active customer.`;
}

/**
 * W-1909: a VOID invoice in a filed tax month. The usual FILED_PERIOD sentence sends the user to void the invoice; a void
 * one is already void, so it points at the one step that is left.
 */
export const INVOICE_CUSTOMER_MOVE_VOID_FILED_PERIOD_COPY: {
  message: string;
  nextStep: InvoiceCustomerMoveNextStep | null;
} = {
  message:
    "This invoice's tax month is already filed, so its customer can't change. Create a new invoice for the right customer.",
  nextStep: null,
};

/** The notice the dialog shows beside the picked customer (owner Q1: the old customer's prices, terms and notes stay). */
export function invoiceCustomerMoveNotice(oldCustomerName: string): string {
  return `Prices, terms and notes were set for ${oldCustomerName}. Check them before you send.`;
}

/** Shown on a sent invoice in place of the picker (owner Q2: two steps, Revert to draft then Change customer). */
export const INVOICE_CUSTOMER_MOVE_SENT_NOTICE =
  "This invoice has been sent. Return it to draft, then change the customer.";

/** W-1909: the words of the void flow (move a VOID invoice, then unvoid it under the new customer). */
export const invoiceCustomerMoveVoidNotice = (newName: string): string =>
  `This invoice stays void. After the move, unvoid it to bill ${newName}.`;
export const invoiceCustomerMoveVoidMoved = (newName: string): string =>
  `Moved to ${newName}. It's still void.`;
export const invoiceCustomerMoveVoidReopened = (newName: string): string =>
  `Reopened as a draft for ${newName}. Check it, then send.`;
