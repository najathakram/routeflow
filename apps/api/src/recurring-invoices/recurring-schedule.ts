import { RecurringFrequency } from "@prisma/client";
import { CronTime } from "cron";
import { startOfCalendarDay } from "../common/calendar-date";
import { resolveZone } from "../common/tenant-time-zone";

/**
 * The run's OWN schedule: the SAME text `RecurringInvoicesService.generateDueRecurringInvoices` is decorated with
 * (`@LeaderCron` sites must carry an inline expression; a structural pin fails if either drifts). A customer restore
 * and a resume ask THIS definition when a billing tick fell (SA-308). W-3063: at 10:00 UTC the US is on the due day;
 * 00:00 UTC takes a template typed for today. The cron's "due" rule is `nextRunAt <= the business's own day at the tick`.
 */
export const RECURRING_INVOICES_CRON = "0 0,10 * * *";

/** The first billing tick AT OR AFTER `t`, from the cron's own schedule (server-local time, like `@Cron`). */
export function firstTickAtOrAfter(t: Date): Date {
  return new CronTime(RECURRING_INVOICES_CRON)
    .getNextDateFrom(new Date(t.getTime() - 1))
    .toJSDate();
}

/** The last billing tick at or before `now`. A cycle has been offered iff it is due by the business's day at THIS tick. */
export function lastTickAtOrBefore(now: Date): Date {
  let tick = firstTickAtOrAfter(new Date(now.getTime() - 86_400_000));
  for (let t = tick; t <= now; t = firstTickAtOrAfter(new Date(t.getTime() + 1))) tick = t;
  return tick;
}

/**
 * The next run of a recurring template strictly after `from`'s calendar day (REG-B46 rules), moved verbatim out
 * of RecurringInvoicesService so a customer RESTORE can advance its templates' schedules without depending on
 * the service. Pure: no query, no write.
 */
export function calcNextRunAt(
  frequency: RecurringFrequency,
  dayOfWeek?: number | null,
  dayOfMonth?: number | null,
  from: Date = new Date(),
  /** The stored date of the run being billed right now, when this advances past it. */
  billedFor?: Date,
): Date {
  if (frequency === RecurringFrequency.MONTHLY) {
    // REG-B46: the old branch called d.setDate(1) BEFORE testing d.getDate() > dom, so
    // the test was always `1 > dom` (false) and the month never advanced — the midnight
    // cron re-selected every MONTHLY template nightly. Decide from `from` itself: the
    // template's dayOfMonth in the earliest month whose occurrence is STRICTLY after
    // `from`'s calendar day, re-applied from `dom` each month and clamped to that
    // month's length (dom 31 → Feb 28 → Mar 31, no drift; Dec → Jan of next year).
    // Clamp first: `dayOfMonth` is a nullable Int with no DB constraint and the PATCH was
    // unvalidated until REG-B92, so a stored 0 or negative is reachable — and it would
    // make the loop below never advance (occurrence(y, m) would land in month m-1 and
    // come straight back to the same date), hanging the event loop and with it the cron
    // and the whole API process. A corrupt row degrades to day 1, never to a hang.
    const dom = Math.min(31, Math.max(1, Math.trunc(Number(dayOfMonth)) || 1));
    const base = new Date(from);
    base.setHours(0, 0, 0, 0);
    const occurrence = (year: number, monthIndex: number): Date => {
      const lastDay = new Date(year, monthIndex + 1, 0).getDate();
      return new Date(year, monthIndex, Math.min(dom, lastDay));
    };
    let next = occurrence(base.getFullYear(), base.getMonth());
    while (next.getTime() <= base.getTime()) {
      next = occurrence(next.getFullYear(), next.getMonth() + 1);
    }
    return next;
  }

  const d = new Date(from);
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() + 1); // always at least tomorrow

  // WEEKLY or BIWEEKLY — the first dayOfWeek from tomorrow (W-2988: tomorrow itself counts)
  const dow = dayOfWeek ?? 1; // default Monday
  const current = d.getDay();
  // Not after billing a date typed off the weekday: tomorrow would bill two days running
  const skip = billedFor && billedFor.getDay() !== dow ? 7 : 0;
  const daysUntil = (dow - current + 7) % 7 || skip;
  d.setDate(d.getDate() + daysUntil);
  if (frequency === RecurringFrequency.BIWEEKLY) d.setDate(d.getDate() + 7);
  return d;
}

/**
 * F-05 (SA-290, SA-308): a customer RESTORE is a pause ending — but only cycles the removal actually skipped are
 * skipped. A cycle was missed iff the last billing tick T (`lastTickAtOrBefore`, i.e. `RECURRING_INVOICES_CRON`) fell
 * INSIDE the removal (`deletedAt <= T <= now`) and the ACTIVE template was due at it (`nextRunAt <= the business's day
 * at T`, the cron's own rule). Then, in the restore's own transaction, the
 * template is advanced to the first occurrence after that day and the reactivation-class audit row (reason
 * CUSTOMER_RESTORED, the skipped cycle, the restoring actor) is written. Otherwise nextRunAt is untouched and the
 * cron bills it normally: an Undo within the same day, a template due today that was never billed, or a failed run
 * given back for retry with no tick inside the removal. A make-up is only an explicit "Run now".
 * The write is conditional on the row still being active AND still at the date we read, so a concurrent change is
 * a no-op, never a second advance.
 */
export async function resumeSchedulesOnRestore(
  tx: any,
  customer: { id: string; tenantId: string | null; deletedAt: Date | null },
  actorUserId: string | null = null,
  now: Date = new Date(),
): Promise<number> {
  const tick = lastTickAtOrBefore(now);
  if (customer.deletedAt && customer.deletedAt > tick) return 0; // no billing tick fell inside the removal
  const { zone } = await resolveZone(tx, { tenantId: customer.tenantId ?? "" });
  const billedDay = startOfCalendarDay(tick, zone);
  const rows: {
    id: string;
    frequency: RecurringFrequency;
    dayOfWeek: number | null;
    dayOfMonth: number | null;
    nextRunAt: Date;
  }[] = await tx.recurringInvoice.findMany({
    where: { customerId: customer.id, isActive: true, nextRunAt: { lte: billedDay } },
    select: { id: true, frequency: true, dayOfWeek: true, dayOfMonth: true, nextRunAt: true },
  });
  let advanced = 0;
  for (const r of rows) {
    const resumedAt = calcNextRunAt(r.frequency, r.dayOfWeek, r.dayOfMonth, billedDay);
    const { count } = await tx.recurringInvoice.updateMany({
      where: { id: r.id, isActive: true, nextRunAt: r.nextRunAt },
      data: { nextRunAt: resumedAt },
    });
    if (count === 0) continue;
    advanced += 1;
    await tx.auditLog.create({
      data: {
        tenantId: customer.tenantId,
        userId: actorUserId,
        action: "recurring-invoice.reactivated",
        entityType: "recurring-invoices",
        entityId: r.id,
        meta: {
          reason: "CUSTOMER_RESTORED",
          skippedCycleDueAt: r.nextRunAt.toISOString(),
          resumedAt: resumedAt.toISOString(),
        },
      },
    });
  }
  return advanced;
}
