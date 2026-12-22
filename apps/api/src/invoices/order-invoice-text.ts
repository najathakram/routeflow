import { addCalendarDays, calendarFieldStamp } from "../common/calendar-date";
import { beganAsInvoiceFirstDraft } from "../orders/invoice-first-origin";
import { newInvoiceText } from "./default-terms";
import { isInvoiceLed, type InvoiceLedConfig } from "./invoice-led";

/** The caller overrides of `InvoicesService.createInvoiceFromOrder` (no route sends `invoiceNotes`, `plainTerms` or `keepDraft`). */
export interface OrderInvoiceOverrides {
  dueDate?: string;
  terms?: string;
  paymentTermsLabel?: string;
  /** Explicit per-invoice deposit — wins over the customer's defaultDepositPercent. */
  depositPercent?: number;
  depositDueDate?: string;
  /** W-2540: the sale's Reference / PO and Subject, stored on every sibling invoice; blank or absent stores nothing. */
  referenceNumber?: string;
  subject?: string;
  /** IF-1S.R PR 3: set (null included) = `newInvoiceText(notes, business default)`, never the "Order #N" fallback. */
  invoiceNotes?: string | null;
  /** IF-1S.R PR 3 (the recurring sale): store what a template run's `create()` stores, never the default terms. */
  plainTerms?: true;
  /** W-2627: a saved invoice-first draft is never sent by deposit-collect-at-order; Issue sends it. */
  keepDraft?: boolean;
}

/**
 * The due date, T&C, payment-terms label and notes of an order-built invoice (moved from createInvoiceFromOrder, SA-065).
 * Due date from configured payment terms (e.g. "Net 30"), unless the caller (e.g. the "New sale" flow) supplied an
 * explicit override; `resolved` is the customer-aware default (the customer's own defaultPaymentTerms wins).
 */
export async function orderInvoiceText(
  overrides: OrderInvoiceOverrides | undefined,
  resolved: { defaultTerms: string; dueDays: number },
  tenantDefaults: { notes: string | null; terms: string | null },
  issueDate: Date,
  billed: BilledOrder,
) {
  const { defaultTerms, dueDays } = resolved;
  if (overrides?.plainTerms)
    // invoices.service.ts create(): only what was sent, and the business T&C (no default terms, so no due date of its own)
    return {
      dueDate: overrides.dueDate ? calendarFieldStamp(overrides.dueDate, "dueDate") : null,
      terms: newInvoiceText(overrides.terms, tenantDefaults.terms),
      paymentTermsLabel: overrides.paymentTermsLabel?.trim() || null,
      notes: await notesOf(overrides, tenantDefaults, billed),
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
    notes: await notesOf(overrides, tenantDefaults, billed),
    // W-2540: the sale's Reference / PO and Subject, trimmed; blank or absent stores null (as before)
    referenceNumber: overrides?.referenceNumber?.trim() || null,
    subject: overrides?.subject?.trim() || null,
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

/** The order an invoice bills, the db that reads its invoice-first marker (W-1855), and the invoice-led switch's reader. */
type BilledOrder = {
  db: Parameters<typeof beganAsInvoiceFirstDraft>[0];
  order: { id: string; orderNumber?: number | string | null };
  featureConfig: InvoiceLedConfig;
  tenantId: string | null | undefined;
};

async function notesOf(
  overrides: OrderInvoiceOverrides | undefined,
  tenantDefaults: { notes: string | null },
  { db, order, featureConfig, tenantId }: BilledOrder,
) {
  if (overrides?.invoiceNotes !== undefined)
    return newInvoiceText(overrides.invoiceNotes, tenantDefaults.notes);
  if (tenantDefaults.notes != null || !order.orderNumber) return tenantDefaults.notes ?? null;
  if (await isInvoiceLed(featureConfig, tenantId)) return null; // W-2540 rule 12
  // W-1855: every invoice of an invoice-first sale (a rebuild after a void included) never prints "Order #N"
  return (await beganAsInvoiceFirstDraft(db, order)) ? null : `Order #${order.orderNumber}`;
}
