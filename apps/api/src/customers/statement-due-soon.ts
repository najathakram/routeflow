import { roundMoney } from "@routeflow/pricing";
import type { StatementDueSoon } from "@routeflow/types";
import {
  addCalendarDays,
  calendarDateFromIso,
  overdueCutoff,
  startOfCalendarDay,
  tenantTodayDay,
} from "../common/calendar-date";
import {
  classifyInvoiceBalance,
  type ClassifiableInvoice,
} from "../invoices/invoice-balance-classify";
import { OPEN_INVOICE_STATUSES } from "../invoices/invoice-status-sets";

/** W-1467: the "due soon" window, in whole tenant calendar days after today (today included). */
export const DUE_SOON_WINDOW_DAYS = 7;

/**
 * W-1467: the staff statement's due-soon figure. The open, issued invoices (`OPEN_INVOICE_STATUSES`) that still
 * owe (the classifier's balanceDue > 0), are not overdue, and whose due DAY falls from the tenant's today through
 * today + `DUE_SOON_WINDOW_DAYS`. Balance = the rounded sum of the classifier's balanceDue; no new money math.
 * Imports `StatementDueSoon` type-only (L-261).
 */
export function statementDueSoon(
  open: ReadonlyArray<ClassifiableInvoice>,
  timeZone: string | null,
  now: Date = new Date(),
): StatementDueSoon {
  const cutoff = overdueCutoff(now, timeZone);
  const today = tenantTodayDay(timeZone, now);
  const end = calendarDateFromIso(
    addCalendarDays(new Date(`${today}T00:00:00.000Z`), DUE_SOON_WINDOW_DAYS),
  );
  let count = 0;
  let sum = 0;
  let next: string | null = null;
  for (const inv of open) {
    if (!(OPEN_INVOICE_STATUSES as readonly string[]).includes(inv.status)) continue;
    if (inv.dueDate == null) continue;
    const { balanceDue, isOverdue } = classifyInvoiceBalance(inv, cutoff);
    if (balanceDue <= 0 || isOverdue) continue;
    const due = calendarDateFromIso(startOfCalendarDay(inv.dueDate, "UTC"));
    if (due < today || due > end) continue;
    count += 1;
    sum += balanceDue;
    if (next === null || due < next) next = due;
  }
  return {
    count,
    balance: roundMoney(sum),
    nextDueDate: next,
    windowDays: DUE_SOON_WINDOW_DAYS,
  };
}
