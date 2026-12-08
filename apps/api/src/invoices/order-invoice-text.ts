import { addCalendarDays, calendarFieldStamp } from "../common/calendar-date";
import { newInvoiceText } from "./default-terms";

/** The caller overrides of `InvoicesService.createInvoiceFromOrder` (no route sends `invoiceNotes`). */
export interface OrderInvoiceOverrides {
  dueDate?: string;
  terms?: string;
  paymentTermsLabel?: string;
  /** Explicit per-invoice deposit — wins over the customer's defaultDepositPercent. */
  depositPercent?: number;
  depositDueDate?: string;
  /** IF-1S.R PR 3: set (null included) = `newInvoiceText(notes, business default)`, never the "Order #N" fallback. */
  invoiceNotes?: string | null;
}

/**
 * The due date, T&C, payment-terms label and notes of an order-built invoice (moved from createInvoiceFromOrder, SA-065).
 * Due date from configured payment terms (e.g. "Net 30"), unless the caller (e.g. the "New sale" flow) supplied an
 * explicit override; `resolved` is the customer-aware default (the customer's own defaultPaymentTerms wins).
 */
export function orderInvoiceText(
  overrides: OrderInvoiceOverrides | undefined,
  resolved: { defaultTerms: string; dueDays: number },
  tenantDefaults: { notes: string | null; terms: string | null },
  issueDate: Date,
  orderNumber: number | string | null | undefined,
) {
  const { defaultTerms, dueDays } = resolved;
  let dueDate: Date;
  if (overrides?.dueDate) {
    dueDate = calendarFieldStamp(overrides.dueDate, "dueDate"); // #2256
  } else {
    dueDate = addCalendarDays(issueDate, dueDays);
  }
  const overrideTerms = overrides?.terms?.trim() || undefined;
  // INVARIANT: whatever string drove the dueDate math above is what gets
  // persisted here — an explicit caller-supplied label when given, else the
  // resolved default-terms label, so the label and the arithmetic can never
  // disagree. An explicit dueDate override with NO label means no term string
  // drove that date, so the label stays null (renders as nothing, exactly like
  // a historical row) rather than claiming arithmetic that never ran.
  // (overrideTerms above is the separate long-form T&C override and never
  // participates in the dueDate computation, so it is not a candidate.)
  const paymentTermsLabel =
    overrides?.paymentTermsLabel?.trim() || (overrides?.dueDate ? null : defaultTerms);
  return {
    dueDate,
    terms: newInvoiceText(overrides?.terms, overrideTerms ?? tenantDefaults.terms ?? defaultTerms), // B1579
    paymentTermsLabel,
    notes:
      overrides?.invoiceNotes !== undefined
        ? newInvoiceText(overrides.invoiceNotes, tenantDefaults.notes)
        : (tenantDefaults.notes ?? (orderNumber ? `Order #${orderNumber}` : null)),
  };
}
