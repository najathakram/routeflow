import { InvoiceStatus } from "@prisma/client";
import { addCalendarDays, calendarDateFromIso, isoFromCalendarDate } from "../common/calendar-date";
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
 * else the tenant's today at the finalize), not from the day the draft was saved; a due date the clerk typed (no label, or one
 * termDays cannot read) keeps its typed gap from that day (keepTypedGap). Nothing stored yet: no overrides, the tenant default applies as before.
 */
export function draftTermsOverrides(
  rows: ReadonlyArray<{
    id?: string;
    terms?: string | null;
    invoiceNumber?: string | null;
    paymentTermsLabel?: string | null;
    issueDate?: Date | null;
    dueDate?: Date | null;
    createdAt?: Date | null;
  }>,
  issueDay: Date,
  keepTypedDue = false,
): TermsOverrides | undefined {
  const own = oldestFirst(rows)[0];
  if (!own) return undefined;
  return {
    ...(own.terms?.trim() ? { terms: own.terms.trim() } : {}),
    ...termsDue(own, issueDay, keepTypedDue),
  };
}

const DAY_MS = 86_400_000;
/** The normal issue path's fallback for a label termDays cannot read (default-terms.ts: `termDays(terms) ?? 30`). */
const FALLBACK_TERM_DAYS = 30;

/**
 * W-1806 R-2514 item 2: a date the clerk typed (a due or deposit date, no term behind it) keeps its typed gap from the issue
 * day: new = `issueDay` + (typed - old issue day), and never before `issueDay`. With no old issue day to measure from, the
 * typed date stays unless it is already before `issueDay`. Calendar days only (UTC-midnight stamps), no money.
 */
function keepTypedGap(typed: Date, oldIssue: Date | null | undefined, issueDay: Date): string {
  const issue = calendarDateFromIso(issueDay);
  const day = calendarDateFromIso(typed);
  const old = calendarDateFromIso(oldIssue);
  if (!old) return day < issue ? issue : day;
  const gap = Math.round(
    (Date.parse(isoFromCalendarDate(day)) - Date.parse(isoFromCalendarDate(old))) / DAY_MS,
  );
  return calendarDateFromIso(
    addCalendarDays(new Date(isoFromCalendarDate(issue)), Math.max(0, gap)),
  );
}

/**
 * The ONE owner of "payment-terms label -> due date" at finalize (draftTermsOverrides and restampPatch both read it): a
 * "Net N" / "Due on Receipt" label is due `issueDay` + N days; a due date with no readable label (none, or one termDays
 * cannot read: "Due on receipt", "Net 0", "NET 7") was typed by the clerk and keeps its gap from the issue day, so an
 * unreadable label NEVER overrides a stored due date (R-2543; the unreadable label itself does not travel). Net 30 (like the
 * normal issue path, R-2513 minor 2) only when there is neither a readable label nor a stored due date. `keepTypedDue`
 * (W-2860, a sale saved to deliver later): the typed date itself stays, whatever day the invoice moves to, and a due date
 * that is not the stored issue day + N was typed too, even beside a readable label.
 */
function termsDue(
  row: { paymentTermsLabel?: string | null; dueDate?: Date | null; issueDate?: Date | null },
  issueDay: Date,
  keepTypedDue: boolean,
): Pick<TermsOverrides, "paymentTermsLabel" | "dueDate"> {
  const label = row.paymentTermsLabel?.trim() || undefined;
  const days = label ? termDays(label) : null;
  const day = calendarDateFromIso;
  const typed = // the label alone can't say: "Edit terms" sends a typed date and leaves the label
    keepTypedDue &&
    days != null &&
    !!row.dueDate &&
    !!row.issueDate &&
    day(row.dueDate) !== day(addCalendarDays(row.issueDate, days));
  if (label && days != null && !typed)
    return {
      paymentTermsLabel: label,
      dueDate: calendarDateFromIso(addCalendarDays(issueDay, days)),
    };
  if (row.dueDate)
    return {
      ...(typed ? { paymentTermsLabel: label } : {}),
      dueDate: keepTypedDue
        ? calendarDateFromIso(row.dueDate)
        : keepTypedGap(row.dueDate, row.issueDate, issueDay),
    };
  return label
    ? { dueDate: calendarDateFromIso(addCalendarDays(issueDay, FALLBACK_TERM_DAYS)) }
    : {};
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
 * finalize computed): its Net N counts from there (termsDue); a due date the clerk typed keeps its gap from the issue
 * day, and so does a deposit date (one on the old issue day moves with it), never landing before the new issue day. `null` when the invoice is not a DRAFT (a sent one keeps the dates it went out with) or already right.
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
  keepTypedDue = false,
): RestampPatch | null {
  if (row.status !== InvoiceStatus.DRAFT) return null;
  const issueDate = calendarDateFromIso(issueDay);
  const oldIssue = calendarDateFromIso(row.issueDate);
  const { dueDate } = termsDue(row, issueDay, keepTypedDue);
  const depositDueDate = row.depositDueDate
    ? keepTypedGap(row.depositDueDate, row.issueDate, issueDay)
    : undefined; // a deposit date is always typed (or the issue day): it keeps its gap
  if (
    issueDate === oldIssue &&
    (dueDate === undefined || dueDate === calendarDateFromIso(row.dueDate)) &&
    (depositDueDate === undefined || depositDueDate === calendarDateFromIso(row.depositDueDate))
  )
    return null;
  return {
    issueDate,
    ...(dueDate ? { dueDate } : {}),
    ...(depositDueDate ? { depositDueDate } : {}),
    ...(row.updatedAt ? { expectedUpdatedAt: new Date(row.updatedAt).toISOString() } : {}),
  };
}
