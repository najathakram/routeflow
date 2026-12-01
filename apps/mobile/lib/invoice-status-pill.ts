import {
  INVOICE_STATUS_BUYER_LABEL,
  INVOICE_STATUS_LABEL,
  invoiceStatusTone,
  type InvoiceStatus,
  type InvoiceStatusTone,
} from "@routeflow/types";

/**
 * W-1470 PR-2 (S-10, AC11): mobile's ONE reading of an invoice status, from the shared table in `@routeflow/types`.
 * The iOS Pill has no blue or stone, so info reads brand and stone reads grey.
 */
export type InvoicePillVariant = "brand" | "green" | "orange" | "red" | "gray";
export interface InvoicePill {
  variant: InvoicePillVariant;
  label: string;
}

const TONE_TO_PILL: Record<InvoiceStatusTone, InvoicePillVariant> = {
  neutral: "gray",
  info: "brand",
  warning: "orange",
  danger: "red",
  success: "green",
  muted: "gray",
  stone: "gray",
};

const OVERDUE: InvoicePill = { variant: "red", label: "Overdue" };

/** Staff screens: the shared tone and staff word. The server's overdue flag (`isOverdue`) reads red Overdue. */
export function staffInvoicePill(status: string, isOverdue?: boolean): InvoicePill {
  if (isOverdue) return OVERDUE;
  const known = (INVOICE_STATUS_LABEL as Record<string, string | undefined>)[status];
  return { variant: TONE_TO_PILL[invoiceStatusTone(status)], label: known ?? status };
}

/**
 * Buyer screens (Q3): the buyer list's words, unchanged. A sent or viewed invoice is still owed, so it reads "Unpaid"
 * (row 318e/R4; it shows under the Unpaid chip). The buyer detail now uses this too, so its Overdue is red like the list.
 */
// Record<InvoiceStatus, …> so a new status fails type-check here (no-hand-typed-enum-mirrors). Draft and Written Off are
// grey and read the shared buyer word, never the raw enum (R-517 L2).
const BUYER_PILL: Record<InvoiceStatus, InvoicePill> = {
  DRAFT: { variant: "gray", label: INVOICE_STATUS_BUYER_LABEL.DRAFT },
  WRITTEN_OFF: { variant: "gray", label: INVOICE_STATUS_BUYER_LABEL.WRITTEN_OFF },
  PAID: { variant: "green", label: "Paid" },
  PARTIAL: { variant: "orange", label: "Partial" },
  SENT: { variant: "orange", label: "Unpaid" },
  VIEWED: { variant: "orange", label: "Unpaid" },
  OVERDUE,
  VOID: { variant: "gray", label: "Void" },
};

export function buyerInvoicePill(status: string, isOverdue?: boolean): InvoicePill {
  if (isOverdue) return OVERDUE;
  return (
    (BUYER_PILL as Record<string, InvoicePill | undefined>)[status] ?? {
      variant: "gray",
      label: status,
    }
  );
}
