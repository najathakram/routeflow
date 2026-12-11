import { API_ERROR_CODES, type InvoiceEditBlockReason } from "@routeflow/types";
import { creditLimitSentence } from "./credit-limit-copy";

/**
 * IF-2.13: the words for every reason an issued invoice can't be edited. The server sends a `reason`, never the words
 * the screen shows (its `message` is for logs and other clients); a new reason breaks the build here until it has copy.
 */
export const INVOICE_EDIT_REFUSAL_COPY: Record<InvoiceEditBlockReason, string> = {
  ORDER_LINKED: "This invoice comes from an order. Change the order and the invoice updates.",
  PART_OF_ORDER:
    "This invoice covers only part of its order. Void it and make a new one, or add a credit note.",
  ORDER_REOPENED_AFTER_PAYMENT:
    "This order was reopened after it was paid. Deliver it again, or give credit.",
  NOT_ADMIN: "Only an admin can change an invoice that was already sent.",
  PAYING_CASH: "A cash payment is waiting for approval. Approve or reject it, then you can edit.",
  PAYING_ONLINE:
    "The customer has an online payment open. You can edit once they pay, it's cancelled, or it expires.",
  PENDING_PAYMENT: "A payment is waiting to be confirmed. Confirm or remove it first, then edit.",
  PAID: "This invoice has a payment, so it can't be changed yet. Add a credit note instead.",
  CREDIT: "A credit memo or return covers part of this invoice, so that part can't change.",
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

/**
 * W-1722: the server's CREDIT reason means two things. A save refused for one credited line says the per-line sentence
 * above; a screen that says the whole invoice can't be edited (the edit page's lock screen, the toast after a memo, the
 * saved page's disabled Edit) says this one.
 */
export const INVOICE_LOCKED_BY_CREDIT =
  "A credit memo or return covers this invoice, so it can't be changed.";

/** The sentence for a whole-invoice lock: CREDIT gets the whole-invoice wording, every other reason its fixed copy. */
export function invoiceLockedCopy(reason: string | null | undefined): string {
  return reason === "CREDIT" ? INVOICE_LOCKED_BY_CREDIT : invoiceEditRefusalCopy(reason);
}

/** The copy for a reason the server sent; an unknown future reason gets a safe sentence, never the server's message. */
export function invoiceEditRefusalCopy(reason: string | null | undefined): string {
  return (
    INVOICE_EDIT_REFUSAL_COPY[reason as InvoiceEditBlockReason] ??
    "This invoice can't be changed right now."
  );
}

/** W-1761: why Void is off (null while it is on), with the path that works. */
export function voidDisabledReason(status: string): string | null {
  if (status === "PAID")
    return "A paid invoice can't be voided. Give credit, or remove the payment first.";
  if (status === "VOID") return "This invoice is already void.";
  if (status === "WRITTEN_OFF") return "This invoice was written off, so it can't be voided.";
  return null;
}

/**
 * W-1761: the sentence under the disabled Edit item, from the server's reason alone plus the invoice status. A paid
 * invoice can't be voided, so the part-of-order advice drops "void it" and names Give credit.
 */
export function invoiceEditHint(
  reason: string | null | undefined,
  status: string,
  /** W-1924: on NOT_ADMIN, the reason an admin would also get (null: an admin could edit). */
  adminReason?: string | null,
): string {
  if (reason === "NOT_ADMIN" && adminReason !== undefined)
    return adminReason === null
      ? `${INVOICE_EDIT_REFUSAL_COPY.NOT_ADMIN} Ask an admin to change it.`
      : invoiceEditHint(adminReason, status);
  if (reason === "PART_OF_ORDER" && status === "PAID")
    return "This invoice covers only part of its order. Give credit instead.";
  return invoiceLockedCopy(reason);
}

/** W-1761: the visible line under a disabled Void item (so it reads on touch too); undefined while Void is on. */
export function voidMenuHint(
  canVoid: boolean,
  status: string,
  readOnlyGate: { readOnly: boolean; line?: string | null },
): string | undefined {
  if (!canVoid) return voidDisabledReason(status) ?? undefined;
  if (readOnlyGate.readOnly) return readOnlyGate.line ?? "This workspace is read-only.";
  return undefined;
}

/**
 * W-1757: the sentence for a refusal the save gave or would give: the credit limit from its own numbers, every other
 * reason from the fixed copy. Never the server's message.
 */
export function invoiceRefusalSentence(
  reason: string | null | undefined,
  refusal?: { limit?: number; exposure?: number } | null,
): string {
  return reason === API_ERROR_CODES.CREDIT_LIMIT_EXCEEDED
    ? creditLimitSentence(refusal?.limit, refusal?.exposure)
    : invoiceEditRefusalCopy(reason);
}
