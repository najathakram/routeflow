import { calendarDateFromIso } from "../common/calendar-date";
import type { ReceivableRow } from "../receivables/receivables-reader";

/**
 * W-1489 PR-A: the rules of the daily "invoices due" staff digest, in one place (service and specs both read them).
 * An invoice is listed on a day when (today - due day) equals one of the tenant's offsets: negative = days BEFORE
 * the due day, 0 = due today, positive = days overdue. Nothing is stored per invoice; "paid" is the read at send time.
 */

/** `invoicing.dueAlertOffsets` presets. "off" is the default: the digest ships dark. */
export const DUE_ALERT_PRESETS = ["off", "due-day", "standard"] as const;
export type DueAlertPreset = (typeof DUE_ALERT_PRESETS)[number];

export const DUE_ALERT_OFFSETS: Record<DueAlertPreset, readonly number[]> = {
  off: [],
  "due-day": [0],
  standard: [-3, 0, 1, 7],
};

/** The `UserPreference.key` of a staff member's opt-out ("false" = off; no row = on), the low-stock convention. */
export const DUE_DIGEST_PREF_KEY = "invoiceDueDigestEnabled";

/** The `EmailDelivery.entityType` of the day marker; `entityId` is the tenant-local day (YYYY-MM-DD). */
export const DUE_DIGEST_ENTITY_TYPE = "DUE_DIGEST_DAY";

/** Signed whole calendar days from the due day to the tenant's today (3 days before due = -3, 7 late = 7). */
export function daysFromDue(todayDay: string, dueDate: Date | string): number {
  const due = calendarDateFromIso(dueDate);
  return Math.round(
    (Date.parse(`${todayDay}T00:00:00Z`) - Date.parse(`${due}T00:00:00Z`)) / 86_400_000,
  );
}

export function isDueAlertPreset(v: unknown): v is DueAlertPreset {
  return (DUE_ALERT_PRESETS as readonly unknown[]).includes(v);
}

export type DueAlertRow = ReceivableRow & { offset: number };

/** The owing rows (receivables reader, balance > 0) whose offset is in `offsets`, soonest due first, then larger balance. */
export function selectDueAlertRows(
  rows: readonly ReceivableRow[],
  todayDay: string,
  offsets: readonly number[],
): DueAlertRow[] {
  return rows
    .filter((r) => r.kind === "OWED" && r.dueDate !== null && r.balance > 0)
    .map((r) => ({ ...r, offset: daysFromDue(todayDay, r.dueDate as Date) }))
    .filter((r) => offsets.includes(r.offset))
    .sort(
      (a, b) =>
        a.offset - b.offset || b.balance - a.balance || a.invoiceId.localeCompare(b.invoiceId),
    );
}
