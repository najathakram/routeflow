/**
 * SA-1299 P4 (B1396, B1385): the ONE home of the sentences staff read when a payment is refused, for web
 * (`apps/web/lib/generic-toast-copy.ts`) and mobile (`apps/mobile/lib/payment-refusal-copy.ts`), so the words
 * cannot drift. Wording by the wording architect (board 7174039419, amended 7174508881): what happened, then the
 * next step; no code shown, no blame. Pure: no React, no network.
 *
 * Staff press "Send" on the invoice page, so the DRAFT sentence says "Send".
 */
import { API_ERROR_CODES, type WrittenOffDoor } from "./api/error-codes";
import type { InvoiceStatus } from "./api/enums";

/** W-3625: the way out of every refusal on a written-off invoice ("Take write-off back" in the invoice's More menu). */
export const TAKE_BACK_WRITE_OFF_FIRST =
  "To change that, take the write-off back on the invoice first.";

/** INVOICE_NOT_PAYABLE: one sentence per body `reason` (DRAFT, VOID, WRITTEN_OFF). */
// Each reason is its own constant, `satisfies InvoiceStatus` so a value that is not an InvoiceStatus fails to compile (L-072).
const REASON_DRAFT = "DRAFT" satisfies InvoiceStatus;
const REASON_VOID = "VOID" satisfies InvoiceStatus;
const REASON_WRITTEN_OFF = "WRITTEN_OFF" satisfies InvoiceStatus;
export const INVOICE_NOT_PAYABLE_COPY: Partial<Record<InvoiceStatus, string>> = {
  [REASON_DRAFT]: "This invoice is still a draft. Issue it first, then record the payment.",
  [REASON_VOID]: "This invoice is void, so it can't take a payment.",
  [REASON_WRITTEN_OFF]: `This invoice was written off, so it can't take a payment. ${TAKE_BACK_WRITE_OFF_FIRST}`,
};

/** INVOICE_NOT_PAYABLE with no or an unknown reason: no claim about the status. */
export const INVOICE_NOT_PAYABLE_DEFAULT_COPY = "This invoice can't take a payment right now.";

/** DRAFT_PAYMENT_HAS_EXCESS: a draft payment cannot carry a leftover. Keeps "Allocate" from the shipped hint (#4512). */
export const DRAFT_PAYMENT_HAS_EXCESS_COPY =
  "A draft payment can't be more than the invoices it pays. Allocate the full amount, or save it as paid.";

/** ADVANCE_NOT_AVAILABLE: an advance from an unconfirmed payment cannot be applied. */
export const ADVANCE_NOT_AVAILABLE_COPY =
  "This advance comes from a payment that isn't confirmed yet, so it can't be applied. Once that payment is confirmed, you can apply it.";

/**
 * W-1797: INVOICE_WRITTEN_OFF_LOCKED. One sentence per door (owner box 2, approved as written; word for word the server's
 * WRITTEN_OFF_DOOR_COPY in apps/api/src/invoices/written-off-rule.ts). Staff see these by code and door, never the body's
 * `message`.
 */
export const WRITTEN_OFF_DOOR_SENTENCE: Record<WrittenOffDoor, (invoiceNumber: string) => string> =
  {
    "invoice-void": (n) => `Invoice ${n} was written off, so it can't be voided.`,
    "payment-void": (n) =>
      `This payment is on invoice ${n}, which was written off, so it can't be voided. The payment stays as recorded.`,
    "payment-delete": (n) =>
      `This payment is on invoice ${n}, which was written off, so it can't be removed. The payment stays as recorded.`,
    "payment-edit": (n) => `Invoice ${n} was written off, so its payments can't be changed.`,
    bounce: (n) =>
      `Invoice ${n} was written off, so this check can't be marked bounced here. It stays recorded as received.`,
    "bounce-fee": (n) => `Invoice ${n} was written off, so a bank fee can't be added to it.`,
    "remove-credit": (n) =>
      `Invoice ${n} was written off, so its credit stays on it and can't be removed.`,
    "credit-note-void": (n) =>
      `This credit paid invoice ${n}, which was written off, so the credit memo can't be voided.`,
    "order-cancel": (n) =>
      `Invoice ${n} was written off, so this order can't be cancelled. Add anything missed on a new order.`,
    "reopen-stop": (n) =>
      `Invoice ${n} for this stop was written off, so the stop can't be reopened. Add anything missed on a new order.`,
    "counter-void": (n) =>
      `Sale ${n} was written off, so it can't be voided. Ring up anything new as a new sale.`,
    "return-cancel": (n) =>
      `This return's credit paid invoice ${n}, which was written off, so the return can't be cancelled.`,
    unvoid: (n) => `Invoice ${n} was written off before it was voided, so it can't be restored.`,
    "order-edit": (n) =>
      `Invoice ${n} was written off, so this order is closed. Add anything missed on a new order.`,
  };

/** INVOICE_WRITTEN_OFF_LOCKED with no known door or no invoice number: no claim about which action was refused. */
export const WRITTEN_OFF_LOCKED_DEFAULT_COPY = `This invoice was written off, so it can't be changed. ${TAKE_BACK_WRITE_OFF_FIRST}`;

/** The confirm line before a staff click that grows the write-off (owner box 1, answer a): the amount joins it. `amount` is already rounded by the caller (roundMoney); this only formats it. */
export function writtenOffGrowConfirmCopy(invoiceNumber: string, amount: number): string {
  const shown = amount.toFixed(2);
  return `Invoice ${invoiceNumber} is written off, so the ${shown} goes onto its write-off. The customer will not owe it again.`;
}

/** The sentence for a door and an invoice number, or the generic one when either is missing or unknown. */
export function writtenOffDoorCopy(door: unknown, invoiceNumber: unknown): string {
  return typeof door === "string" &&
    Object.prototype.hasOwnProperty.call(WRITTEN_OFF_DOOR_SENTENCE, door) &&
    typeof invoiceNumber === "string" &&
    invoiceNumber.length > 0
    ? // a void invoice has no write-off on it to take back, so that door names no step
      `${WRITTEN_OFF_DOOR_SENTENCE[door as WrittenOffDoor](invoiceNumber)}${door === "unvoid" ? "" : ` ${TAKE_BACK_WRITE_OFF_FIRST}`}`
    : WRITTEN_OFF_LOCKED_DEFAULT_COPY;
}

/** The fixed sentence for a payment refusal in `err`'s response body (`code`, and `reason` for INVOICE_NOT_PAYABLE), or null. */
export function paymentRefusalCopy(err: unknown): string | null {
  const data = (err as { response?: { data?: unknown } } | null | undefined)?.response?.data;
  if (!data || typeof data !== "object") return null;
  const { code, reason, door, invoiceNumber } = data as {
    code?: unknown;
    reason?: unknown;
    door?: unknown;
    invoiceNumber?: unknown;
  };
  if (code === API_ERROR_CODES.INVOICE_WRITTEN_OFF_LOCKED)
    return writtenOffDoorCopy(door, invoiceNumber);
  if (code === API_ERROR_CODES.INVOICE_NOT_PAYABLE) {
    return typeof reason === "string" &&
      Object.prototype.hasOwnProperty.call(INVOICE_NOT_PAYABLE_COPY, reason)
      ? (INVOICE_NOT_PAYABLE_COPY[reason as InvoiceStatus] ?? INVOICE_NOT_PAYABLE_DEFAULT_COPY)
      : INVOICE_NOT_PAYABLE_DEFAULT_COPY;
  }
  if (code === API_ERROR_CODES.DRAFT_PAYMENT_HAS_EXCESS) return DRAFT_PAYMENT_HAS_EXCESS_COPY;
  if (code === API_ERROR_CODES.ADVANCE_NOT_AVAILABLE) return ADVANCE_NOT_AVAILABLE_COPY;
  return null;
}
