/**
 * Row 02 follow-up (LT-4): the mobile invoice list's Paid / credit / Days overdue figures, the same as the web history
 * (apps/web/lib/customer-invoice-history.ts `invoiceRowFigures`, apps/web/lib/days-past-due.ts `daysPastDue`,
 * apps/web/lib/calendar-date.ts `calendarDayInZone`). Mobile mirrors web: same rules, only the UI differs.
 */
import { roundMoney } from "@routeflow/pricing";
import { calendarDateFromIso } from "./calendar-date";

/** The business's own calendar day (YYYY-MM-DD) in `timeZone`; an unknown zone reads as UTC, never throws. */
export function calendarDayInZone(timeZone: string, now: Date = new Date()): string {
  let parts: { year: number; month: number; day: number };
  try {
    const p = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).formatToParts(now);
    const at = (t: string) => Number(p.find((x) => x.type === t)?.value);
    parts = { year: at("year"), month: at("month"), day: at("day") };
  } catch {
    parts = { year: now.getUTCFullYear(), month: now.getUTCMonth() + 1, day: now.getUTCDate() };
  }
  const pad = (n: number, w: number) => String(n).padStart(w, "0");
  return `${pad(parts.year, 4)}-${pad(parts.month, 2)}-${pad(parts.day, 2)}`;
}

/** Whole calendar days past the due date on the tenant's day. 0 when due today, not yet due, or no due date. */
export function daysPastDue(tenantDay: string, dueDate: string | null | undefined): number {
  const due = calendarDateFromIso(dueDate);
  if (!due || !/^\d{4}-\d{2}-\d{2}$/.test(tenantDay)) return 0;
  const diff = Math.round(
    (Date.parse(`${tenantDay}T00:00:00Z`) - Date.parse(`${due}T00:00:00Z`)) / 86_400_000,
  );
  return diff > 0 ? diff : 0;
}

/**
 * Paid is the server's cash `paidAmount`; credit-note money and advance money are each shown beside it under their own
 * word (R-455, as web's invoiceRowFigures: never folded into one "credit" figure, never into Paid); days overdue only when
 * the server says overdue.
 */
export function invoiceRowFigures(
  inv: {
    paidAmount?: number | null;
    creditApplied?: number | null;
    advanceApplied?: number | null;
    isOverdue?: boolean | null;
    dueDate?: string | null;
  },
  tenantDay: string | undefined,
): { paid: number; credit: number; advance: number; daysOverdue: number | null } {
  return {
    paid: inv.paidAmount ?? 0,
    credit: roundMoney(inv.creditApplied ?? 0),
    advance: roundMoney(inv.advanceApplied ?? 0),
    daysOverdue: inv.isOverdue === true && tenantDay ? daysPastDue(tenantDay, inv.dueDate) : null,
  };
}

/** The row's overdue figure, in web's two-fact wording (SA-C 7281812566): "Overdue by 1 day", "Overdue by 19 days". */
export function overdueLine(days: number): string {
  return `Overdue by ${days} ${days === 1 ? "day" : "days"}`;
}
