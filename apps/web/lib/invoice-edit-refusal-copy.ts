import type { InvoiceEditBlockReason } from "@routeflow/types";

/**
 * IF-2.13: the words for every reason an issued invoice can't be edited. The server sends a `reason`, never the words
 * the screen shows (its `message` is for logs and other clients); a new reason breaks the build here until it has copy.
 */
export const INVOICE_EDIT_REFUSAL_COPY: Record<InvoiceEditBlockReason, string> = {
  ORDER_LINKED: "This invoice comes from an order. Change the order and the invoice updates.",
  PART_OF_ORDER:
    "This invoice covers only part of its order. Void it and make a new one, or add a credit note.",
  NOT_ADMIN: "Only an admin can change an invoice that was already sent.",
  PAYING_CASH: "A cash payment is waiting for approval. Approve or reject it, then you can edit.",
  PAYING_ONLINE:
    "The customer has an online payment open. You can edit once they pay, it's cancelled, or it expires.",
  PENDING_PAYMENT: "A payment is waiting to be confirmed. Confirm or remove it first, then edit.",
  PAID: "This invoice has a payment, so it can't be changed yet. Add a credit note instead.",
  CREDIT: "A credit note or return covers part of this invoice, so that part can't change.",
  VOID: "This invoice is void. Restore it first, then edit it.",
  WRITTEN_OFF: "This invoice was written off, so it can't be changed.",
  FILED: "This invoice is in a tax month that was already filed.",
  ISSUE_DATE: "The invoice date can't change on a sent invoice.",
  DEPOSIT:
    "The deposit terms stay as sent. Add a credit note or a new invoice to change what is owed.",
  ZERO_TOTAL: "A sent invoice can't go to zero. Void it or add a credit note.",
  UNIT_LINE: "A sent invoice with a line sold by a unit can't change its lines yet.",
  TOTAL_NOT_FROM_LINES: "This invoice's total is not what its lines add up to.",
};

/** The copy for a reason the server sent; an unknown future reason gets a safe sentence, never the server's message. */
export function invoiceEditRefusalCopy(reason: string | null | undefined): string {
  return (
    INVOICE_EDIT_REFUSAL_COPY[reason as InvoiceEditBlockReason] ??
    "This invoice can't be changed right now."
  );
}
