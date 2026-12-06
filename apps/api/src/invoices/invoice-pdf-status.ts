import type { InvoiceStatusTone } from "@routeflow/types";
import {
  INVOICE_STATUS_LABEL,
  invoiceStatusTone,
  invoiceTwoFactView,
} from "./invoice-two-fact-status";
import { OPEN_INVOICE_STATUSES } from "./invoice-status-sets";

/**
 * W-1470 PR-B: the invoice PDF's status badge. The WORDS and the TONE are the staff screens' own
 * (`invoiceTwoFactView`, `invoiceStatusTone`, API literal copy `invoice-two-fact-status.ts`, pinned to `@routeflow/types` by its parity spec); the overdue fact and the balance are the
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
}

const view = (input: PdfStatusInput, balance: number | string) =>
  invoiceTwoFactView({
    ...input,
    balanceDue: balance,
    isOverdue: input.isOverdue ?? false,
    dueDate: input.dueDate,
    tenantDay: input.tenantDay,
  });

const hasFigures = (i: PdfStatusInput) => i.balanceDue != null && i.isOverdue != null;

/**
 * The payment state the stamp is decided on (pdfTotalsVisibility reads it): "PAID" when the server says nothing is owed
 * (its `balanceDue` is 0 on an issued invoice, or the status is PAID), else the two-fact payment state. The stored status
 * never decides; a read without the server's two figures can only say PAID for a stored PAID.
 */
export function pdfPaymentState(input: PdfStatusInput): string {
  if (input.status === "PAID") return "PAID";
  if (!hasFigures(input)) return input.status;
  const state = view(input, input.balanceDue as number | string).state;
  const open = (OPEN_INVOICE_STATUSES as readonly string[]).includes(state);
  return open && Number(input.balanceDue) <= 0 ? "PAID" : state;
}

/**
 * `hidePayment` is pdfTotalsVisibility's `!paymentFact` (the one owner of the Amount Paid switch): the badge says no more
 * about payment than the totals block does, so it reads the view with the whole total owed. A part balance then no
 * longer reads Partial, whatever the stored status; the non-payment words (Sent, Due in N, Overdue by N days) print.
 */
export function pdfStatusBadge(input: PdfStatusInput, hidePayment = false): PdfStatusBadge {
  // Without the server's two figures the stored status speaks, as the screens do (invoice-status-display.tsx);
  // with the payment fact hidden a stored PARTIAL speaks as Sent.
  if (!hasFigures(input)) {
    const status = hidePayment && input.status === "PARTIAL" ? "SENT" : input.status;
    const label = (INVOICE_STATUS_LABEL as Record<string, string | undefined>)[status];
    return { label: label ?? status, ...TONE_COLORS[invoiceStatusTone(status)] };
  }
  const v = view(input, hidePayment ? input.total : (input.balanceDue as number | string));
  return { label: v.label, ...TONE_COLORS[v.tone] };
}
