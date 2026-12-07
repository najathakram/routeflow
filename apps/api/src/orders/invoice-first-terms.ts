import { InvoiceStatus } from "@prisma/client";
import { addCalendarDays, calendarDateFromIso } from "../common/calendar-date";
import { termDays } from "../invoices/payment-terms";
import { oldestFirst } from "./sale-options";

/** What createInvoiceFromOrder takes as the caller's terms (the same override shape createSale passes). */
export interface TermsOverrides {
  dueDate?: string;
  terms?: string;
  paymentTermsLabel?: string;
}

/**
 * IF-1S.7 7b fix 3: the terms an invoice built at FINALIZE takes. The draft's own invoice(s) hold what the clerk chose at
 * the draft (createSale passed it); an invoice the finalize has to build (a sibling the first run left out) takes the
 * OLDEST one's T&C and payment-terms label instead of the tenant default. A "Net N" label counts its due date from
 * `issueDay`, the day createInvoiceFromOrder issues the invoice on (orderInvoiceIssueDate: a backdated draft's order date,
 * else the tenant's today at the finalize), not from the day the draft was saved; a due date the clerk typed (no label) is
 * kept as typed. Nothing stored yet: no overrides, the tenant default applies as before.
 */
export function draftTermsOverrides(
  rows: ReadonlyArray<{
    id?: string;
    terms?: string | null;
    paymentTermsLabel?: string | null;
    dueDate?: Date | null;
    createdAt?: Date | null;
  }>,
  issueDay: Date,
): TermsOverrides | undefined {
  const own = oldestFirst(rows)[0];
  if (!own) return undefined;
  return {
    ...(own.terms?.trim() ? { terms: own.terms.trim() } : {}),
    ...termsDue(own, issueDay),
  };
}

/**
 * The ONE owner of "payment-terms label -> due date" at finalize (draftTermsOverrides and restampPatch both read it): a
 * "Net N" / "Due on Receipt" label is due `issueDay` + N days; a due date with no label was typed by the clerk and is kept as typed.
 */
function termsDue(
  row: { paymentTermsLabel?: string | null; dueDate?: Date | null },
  issueDay: Date,
): Pick<TermsOverrides, "paymentTermsLabel" | "dueDate"> {
  const label = row.paymentTermsLabel?.trim() || undefined;
  const days = termDays(label);
  if (label && days != null)
    return {
      paymentTermsLabel: label,
      dueDate: calendarDateFromIso(addCalendarDays(issueDay, days)),
    };
  return row.dueDate ? { dueDate: calendarDateFromIso(row.dueDate) } : {};
}

/** The header fields `InvoicesService.update` takes to restamp a draft's invoice (calendar days; the token guards a stale row). */
export interface RestampPatch {
  issueDate: string;
  dueDate?: string;
  depositDueDate?: string;
  expectedUpdatedAt?: string;
}

/**
 * W-1806: a draft's invoice keeps the dates it was saved with, so finalizing a draft days later would send it dated the day
 * it was saved (and maybe already overdue). The patch that moves a still-DRAFT invoice onto `issueDay` (the one issue day
 * finalize computed): its Net N counts from there (termsDue); a due date the clerk typed stays; a deposit due on the old issue
 * day moves with it. `null` when the invoice is not a DRAFT (a sent one keeps the dates it went out with) or already right.
 */
export function restampPatch(
  row: {
    status?: string;
    issueDate?: Date | null;
    dueDate?: Date | null;
    depositDueDate?: Date | null;
    paymentTermsLabel?: string | null;
    updatedAt?: Date | null;
  },
  issueDay: Date,
): RestampPatch | null {
  if (row.status !== InvoiceStatus.DRAFT) return null;
  const issueDate = calendarDateFromIso(issueDay);
  const oldIssue = calendarDateFromIso(row.issueDate);
  const { dueDate } = termsDue(row, issueDay);
  if (
    issueDate === oldIssue &&
    (dueDate === undefined || dueDate === calendarDateFromIso(row.dueDate))
  )
    return null;
  return {
    issueDate,
    ...(dueDate ? { dueDate } : {}),
    ...(row.depositDueDate && calendarDateFromIso(row.depositDueDate) === oldIssue
      ? { depositDueDate: issueDate }
      : {}),
    ...(row.updatedAt ? { expectedUpdatedAt: new Date(row.updatedAt).toISOString() } : {}),
  };
}
