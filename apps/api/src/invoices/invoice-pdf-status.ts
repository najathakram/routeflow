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
const TONE_COLORS: Record<InvoiceStatusTone, { bg: string; color: string }> = {
  neutral: { bg: "#f1f5f9", color: "#64748b" },
  info: { bg: "#dbeafe", color: "#1d4ed8" },
  warning: { bg: "#fef3c7", color: "#d97706" },
  danger: { bg: "#fee2e2", color: "#dc2626" },
  success: { bg: "#dcfce7", color: "#16a34a" },
  muted: { bg: "#f1f5f9", color: "#64748b" },
  stone: { bg: "#f5f5f4", color: "#78716c" },
};

export interface PdfStatusInput {
  status: string;
  total: number | string;
  balanceDue?: number | string | null;
  isOverdue?: boolean | null;
  dueDate?: string | null;
  tenantDay?: string | null;
}

export function pdfStatusBadge(input: PdfStatusInput): {
  label: string;
  bg: string;
  color: string;
} {
  const { balanceDue, isOverdue } = input;
  // Without the server's two figures the stored status speaks, as the screens do (invoice-status-display.tsx).
  if (balanceDue == null || isOverdue == null) {
    const label = (INVOICE_STATUS_LABEL as Record<string, string | undefined>)[input.status];
    return { label: label ?? input.status, ...TONE_COLORS[invoiceStatusTone(input.status)] };
  }
  const view = invoiceTwoFactView({
    ...input,
    balanceDue,
    isOverdue,
    dueDate: input.dueDate,
    tenantDay: input.tenantDay,
  });
  return { label: view.label, ...TONE_COLORS[view.tone] };
}
