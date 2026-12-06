import {
  INVOICE_STATUS_LABEL,
  invoiceStatusTone,
  invoiceTwoFactView,
  type InvoiceStatusTone,
} from "@routeflow/types";

/**
 * W-1470 PR-B: the invoice PDF's status badge. The WORDS and the TONE are the staff screens' own
 * (`invoiceTwoFactView`, `invoiceStatusTone` in `@routeflow/types`); the overdue fact and the balance are the
 * server's (`classifyInvoiceBalance`, fed in by invoice-pdf.service). This file only turns a tone into the two
 * hex colours react-pdf needs (it has no CSS classes); `Record<InvoiceStatusTone, ...>` fails type-check when a
 * tone is added. Pure, so it is tested without the (jest-mocked) template.
 */
/** Every pair reaches 4.5:1 for 8 pt bold (the template's own GRAY, SUCCESS, WARNING and DANGER all fall short on their tints); invoice-pdf-status.spec.ts computes it. */
export const TONE_COLORS: Record<InvoiceStatusTone, { bg: string; color: string }> = {
  neutral: { bg: "#f1f5f9", color: "#475569" },
  info: { bg: "#dbeafe", color: "#1d4ed8" },
  warning: { bg: "#fef3c7", color: "#92400e" },
  danger: { bg: "#fee2e2", color: "#b91c1c" },
  success: { bg: "#dcfce7", color: "#15803d" },
  muted: { bg: "#f1f5f9", color: "#475569" },
  stone: { bg: "#f5f5f4", color: "#57534e" },
};

export interface PdfStatusInput {
  status: string;
  total: number | string;
  balanceDue?: number | string | null;
  isOverdue?: boolean | null;
  dueDate?: string | null;
  tenantDay?: string | null;
}

export interface PdfStatusBadge {
  label: string;
  bg: string;
  color: string;
  /** The payment state the server's figures give (before any hiding): what pdfTotalsVisibility decides the stamp on. */
  paymentState: string;
}

/**
 * `hidePayment` (the tenant's Amount Paid switch, read from pdfTotalsVisibility's own inputs): the badge says no more
 * about payment than the totals block does, so it reads the view with the whole total owed. A part balance then no
 * longer reads Partial; the non-payment part (Sent, Due in N, Overdue by N days) still prints.
 */
export function pdfStatusBadge(input: PdfStatusInput, hidePayment = false): PdfStatusBadge {
  const { balanceDue, isOverdue } = input;
  // Without the server's two figures the stored status speaks, as the screens do (invoice-status-display.tsx).
  if (balanceDue == null || isOverdue == null) {
    const label = (INVOICE_STATUS_LABEL as Record<string, string | undefined>)[input.status];
    return {
      label: label ?? input.status,
      ...TONE_COLORS[invoiceStatusTone(input.status)],
      paymentState: input.status,
    };
  }
  const two = (balance: number | string) =>
    invoiceTwoFactView({
      ...input,
      balanceDue: balance,
      isOverdue,
      dueDate: input.dueDate,
      tenantDay: input.tenantDay,
    });
  const full = two(balanceDue);
  const view = hidePayment ? two(input.total) : full;
  return { label: view.label, ...TONE_COLORS[view.tone], paymentState: full.state };
}
