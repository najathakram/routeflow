/**
 * SA-1316: the job keys a `StaffAlertDay` day mark may carry. `kind` is a String column (not a Prisma enum), so a later
 * staff digest is one key here, never a migration sitting. A key equals the job's `@LeaderCron` key. Every writer of a
 * day mark must pass its kind through `isStaffAlertKind`; an unknown kind is refused, never stored.
 */
export const STAFF_ALERT_KINDS = ["invoices.dueDateAlerts"] as const;

export type StaffAlertKind = (typeof STAFF_ALERT_KINDS)[number];

export function isStaffAlertKind(value: unknown): value is StaffAlertKind {
  return typeof value === "string" && (STAFF_ALERT_KINDS as readonly string[]).includes(value);
}
