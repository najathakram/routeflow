/**
 * Shared formatting utilities.
 * Import from "@/lib/formatting" instead of redefining per-file.
 */

import { formatReceiptMoney } from "@routeflow/pricing";

/** Format number as USD currency, e.g. $1,234.56 */
export function fmt(n: number): string {
  return formatReceiptMoney(n);
}

/** Format number as USD without cents, e.g. $1,235 */
export function fmtShort(n: number): string {
  if (n >= 1000) return `$${(n / 1000).toFixed(1)}k`;
  return fmt(n);
}

/**
 * Format a real timestamp (`createdAt`, `paidAt`, `settledAt`, …) as "Mar 30, 2026"
 * in the VIEWER'S LOCAL timezone. Returns "\u2014" for null/invalid.
 *
 * For a calendar date stored at UTC midnight (`issueDate`, `dueDate`, `billDate`,
 * `expiresAt`, …) use `fmtCalendarDate` instead — local formatting renders UTC
 * midnight as the PREVIOUS day for any negative-UTC-offset viewer.
 */
export function fmtDate(d?: string | null): string {
  if (!d) return "\u2014";
  const dt = new Date(d);
  if (isNaN(dt.getTime())) return "\u2014";
  return dt.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
}

/**
 * Format a CALENDAR date as "Mar 30, 2026". Returns "\u2014" for null/invalid.
 *
 * Calendar dates (issueDate, dueDate, billDate, expiresAt, …) are stored at UTC
 * midnight — the meaningful part is the YYYY-MM-DD, not a moment in time. Formatting
 * them in the viewer's local timezone would render UTC midnight as the PREVIOUS day
 * for any negative-UTC-offset viewer (all of the Americas), so we format the UTC
 * calendar components directly via `timeZone: "UTC"`.
 *
 * Do NOT use this for real timestamps (`createdAt`, `paidAt`, `settledAt`, `startedAt`,
 * …) — those carry a meaningful time-of-day and must keep rendering in local time,
 * otherwise an evening event lands on the next calendar day. Mirrors `fmtCalendarDate`
 * in apps/mobile/lib/format-date.ts.
 */
export function fmtCalendarDate(d?: string | null): string {
  if (!d) return "\u2014";
  const dt = new Date(d);
  if (isNaN(dt.getTime())) return "\u2014";
  return dt.toLocaleDateString("en-US", {
    timeZone: "UTC",
    month: "short",
    day: "numeric",
    year: "numeric",
  });
}

/** `fmtCalendarDate` without the year when it is this one: "Dec 3", "Dec 3, 2025". */
export const fmtCalendarDay = (d?: string | null) =>
  fmtCalendarDate(d).replace(`, ${new Date().getFullYear()}`, "");

/**
 * A payment's day on a buyer portal page ("30 Nov 2026"): the server's `day` (the business's, W-3064), read as a plain
 * date; without it (an older API during a deploy) the moment on this computer. "N/A" with neither.
 */
export function fmtPaymentDay(day: string | undefined, moment: string | null): string {
  const value = day ?? moment;
  if (!value) return "N/A";
  return new Date(value).toLocaleDateString("en-GB", {
    day: "2-digit",
    month: "short",
    year: "numeric",
    ...(day ? { timeZone: "UTC" } : {}),
  });
}

/**
 * A stock movement's `effectiveAt` is either a day somebody chose (stored at exactly 00:00:00.000Z) or the
 * real moment it happened. Same rule as the API's `collectedDayOf`: exact UTC midnight is a day, the rest a moment.
 * Returns "UTC" for a chosen day, else undefined (the viewer's zone), for `timeZone:` in a caller's own format.
 */
export function dayStampZone(iso: string): "UTC" | undefined {
  const dt = new Date(iso);
  return !isNaN(dt.getTime()) && dt.getTime() % 86_400_000 === 0 ? "UTC" : undefined;
}

/** A movement's date: a chosen day as "Nov 1, 2026", a real moment with its local time. "\u2014" for null/invalid. */
export function fmtMovementDate(iso?: string | null): string {
  if (!iso) return "\u2014";
  const dt = new Date(iso);
  if (isNaN(dt.getTime())) return "\u2014";
  if (dayStampZone(iso)) return fmtCalendarDate(iso);
  return dt.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/** The time a report was read, in the viewer's locale ("Dec 12, 2026, 3:40 PM"). */
export function asOfLabel(iso: string): string {
  return new Date(iso).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

/**
 * Format a CALENDAR date with its weekday, e.g. "Mon, Jun 10" (short) or
 * "Wednesday, June 10" (long). Returns "—" for null/invalid — same
 * empty-input handling as `fmtCalendarDate`.
 *
 * Same UTC-anchoring rationale as `fmtCalendarDate`: the stored value is a
 * UTC-midnight calendar date, so its UTC calendar components are rendered
 * directly rather than the viewer's local timezone. Locale is left to the
 * viewer's browser (`undefined`), matching `toLocaleDateString`'s prior
 * behavior before the UTC-anchoring fix.
 */
export function fmtCalendarDateWithWeekday(
  d: string | null | undefined,
  weekday: "short" | "long",
): string {
  if (!d) return "—";
  const dt = new Date(d);
  if (isNaN(dt.getTime())) return "—";
  return dt.toLocaleDateString(undefined, {
    timeZone: "UTC",
    weekday,
    month: weekday === "long" ? "long" : "short",
    day: "numeric",
  });
}

/** Today's date in YYYY-MM-DD format */
export function todayIso(): string {
  return new Date().toISOString().slice(0, 10);
}

/** Today's date in the browser's LOCAL calendar (YYYY-MM-DD) - what a date <input> shows as today. */
export function todayLocalIso(): string {
  const d = new Date();
  const pad = (n: number, len = 2) => String(n).padStart(len, "0");
  return `${pad(d.getFullYear(), 4)}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/**
 * Whole calendar days from the viewer's LOCAL today until a stored
 * UTC-midnight calendar date. Negative = that many days overdue. The due
 * date's day is read in UTC (it is a calendar value — see fmtCalendarDate);
 * "today" is the viewer's local calendar day. Mixing the two the other way
 * round is the badge variant of the −1-day bug.
 */
export function calendarDaysUntil(d?: string | null): number | null {
  if (!d) return null;
  const dt = new Date(d);
  if (isNaN(dt.getTime())) return null;
  const dueUTC = Date.UTC(dt.getUTCFullYear(), dt.getUTCMonth(), dt.getUTCDate());
  const now = new Date();
  const todayUTC = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
  return Math.round((dueUTC - todayUTC) / 86_400_000);
}

/**
 * B910: sentinel-email helpers (`isInternalEmail`, `displayEmail`,
 * `NO_EMAIL_COPY`) now have ONE implementation in `@routeflow/types`
 * (`internal-email.ts` there) — re-exported here so every existing
 * `@/lib/formatting` import keeps working. Mobile re-exports the same module. The api
 * CANNOT value-import it from runtime source, so it keeps a LOCAL copy
 * (`apps/api/src/common/internal-email.ts`) pinned functionally equal by its spec.
 */
export { displayEmail, isInternalEmail, NO_EMAIL_COPY } from "@routeflow/types";
