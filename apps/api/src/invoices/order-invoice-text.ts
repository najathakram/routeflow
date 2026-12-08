import { addCalendarDays, calendarFieldStamp } from "../common/calendar-date";
import { newInvoiceText } from "./default-terms";

/** The caller overrides of `InvoicesService.createInvoiceFromOrder` (no route sends `invoiceNotes` or `plainTerms`). */
export interface OrderInvoiceOverrides {
  dueDate?: string;
  terms?: string;
  paymentTermsLabel?: string;
  /** Explicit per-invoice deposit — wins over the customer's defaultDepositPercent. */
  depositPercent?: number;
  depositDueDate?: string;
  /** IF-1S.R PR 3: set (null included) = `newInvoiceText(notes, business default)`, never the "Order #N" fallback. */
  invoiceNotes?: string | null;
  /** IF-1S.R PR 3 (the recurring sale): store what a template run's `create()` stores, never the default terms. */
  plainTerms?: true;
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
  if (overrides?.plainTerms)
    // invoices.service.ts create(): only what was sent, and the business T&C (no default terms, so no due date of its own)
    return {
      dueDate: overrides.dueDate ? calendarFieldStamp(overrides.dueDate, "dueDate") : null,
      terms: newInvoiceText(overrides.terms, tenantDefaults.terms),
      paymentTermsLabel: overrides.paymentTermsLabel?.trim() || null,
      notes: notesOf(overrides, tenantDefaults, orderNumber),
    };
  const { dueDate, paymentTermsLabel } = orderInvoiceDue(
    overrides,
    issueDate,
    defaultTerms,
    dueDays,
  );
  const overrideTerms = overrides?.terms?.trim() || undefined;
  return {
    dueDate,
    terms: newInvoiceText(overrides?.terms, overrideTerms ?? tenantDefaults.terms ?? defaultTerms), // B1579
    paymentTermsLabel,
    notes: notesOf(overrides, tenantDefaults, orderNumber),
  };
}

/** The due date and the label that drove it: both order-invoice builders (createInvoiceFromOrder and its WithTenant twin). */
export function orderInvoiceDue(
  overrides: Pick<OrderInvoiceOverrides, "dueDate" | "paymentTermsLabel"> | undefined,
  issueDate: Date,
  defaultTerms: string,
  dueDays: number,
) {
  const dueDate = overrides?.dueDate
    ? calendarFieldStamp(overrides.dueDate, "dueDate") // #2256
    : addCalendarDays(issueDate, dueDays);
  // INVARIANT: whatever string drove the dueDate math above is what gets
  // persisted here — an explicit caller-supplied label when given, else the
  // resolved default-terms label, so the label and the arithmetic can never
  // disagree. An explicit dueDate override with NO label means no term string
  // drove that date, so the label stays null (renders as nothing, exactly like
  // a historical row) rather than claiming arithmetic that never ran.
  // (the long-form T&C override never participates in the dueDate computation.)
  const paymentTermsLabel =
    overrides?.paymentTermsLabel?.trim() || (overrides?.dueDate ? null : defaultTerms);
  return { dueDate, paymentTermsLabel };
}

const notesOf = (
  overrides: OrderInvoiceOverrides | undefined,
  tenantDefaults: { notes: string | null },
  orderNumber: number | string | null | undefined,
) =>
  overrides?.invoiceNotes !== undefined
    ? newInvoiceText(overrides.invoiceNotes, tenantDefaults.notes)
    : (tenantDefaults.notes ?? (orderNumber ? `Order #${orderNumber}` : null));
