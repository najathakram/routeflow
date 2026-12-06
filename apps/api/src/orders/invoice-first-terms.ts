import { addCalendarDays, calendarDateFromIso } from "../common/calendar-date";
import { termDays } from "../invoices/payment-terms";

/** What createInvoiceFromOrder takes as the caller's terms (the same override shape createSale passes). */
export interface TermsOverrides {
  dueDate?: string;
  terms?: string;
  paymentTermsLabel?: string;
}

/**
 * IF-1S.7 7b fix 3: the terms an invoice built at FINALIZE takes. The draft's own invoice(s) hold what the clerk chose at
 * the draft (createSale passed it); an invoice the finalize has to build (a sibling the first run left out) takes the
 * OLDEST one's T&C and payment-terms label instead of the tenant default. A "Net N" label counts its due date from the SEND
 * day (`sendDay`, the tenant's today at the finalize), not from the day the draft was saved; a due date the clerk typed
 * (no label) is kept as typed. Nothing stored yet: no overrides, the tenant default applies as before.
 */
export function draftTermsOverrides(
  rows: ReadonlyArray<{
    terms?: string | null;
    paymentTermsLabel?: string | null;
    dueDate?: Date | null;
    createdAt?: Date | null;
  }>,
  sendDay: Date,
): TermsOverrides | undefined {
  const own = [...rows].sort(
    (a, b) => +new Date(a.createdAt ?? 0) - +new Date(b.createdAt ?? 0),
  )[0];
  if (!own) return undefined;
  const label = own.paymentTermsLabel?.trim() || undefined;
  const days = termDays(label);
  return {
    ...(own.terms?.trim() ? { terms: own.terms.trim() } : {}),
    ...(label && days != null
      ? {
          paymentTermsLabel: label,
          dueDate: calendarDateFromIso(addCalendarDays(sendDay, days)),
        }
      : own.dueDate
        ? { dueDate: calendarDateFromIso(own.dueDate) }
        : {}),
  };
}
