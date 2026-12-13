import { BadRequestException } from "@nestjs/common";
// Runtime lists come from pricing (the API never value-imports @routeflow/types, L-261), pinned to the shared ones.
import { STATEMENT_KINDS, STATEMENT_RANGE_MAX_MONTHS } from "@routeflow/pricing";
import type { StatementOptions } from "@routeflow/types";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { parseCalendarDay, startOfLocalDay, tenantTodayDay } from "../common/calendar-date";

/**
 * W-1475 (row 09): a statement's days become instants ONCE, here, on the tenant's calendar. Every later read binds
 * these instants (the reader, the activity lists), so the figures and the period line can never disagree.
 *
 * - `OPEN` (default): the figures at the END of `asOf` (default the tenant's today): `end` = the local midnight after it.
 * - `ACTIVITY`: the period `[start, end)` = local midnight of `from` to the local midnight after `to`; `to` defaults to
 *   the tenant's today and `from` to the first of `to`'s month.
 * - Half-open and DST-safe (`startOfLocalDay`). `current` is true when the window ends at or after `now`: the caller
 *   then reads today's figures, never a historical body (W-1475 section 5).
 *
 * Refusals are 400s with a code (R1): a day after the tenant's today, `from` after `to`, a period over
 * `STATEMENT_RANGE_MAX_MONTHS`, options of the other kind; a malformed day or kind is a 400 without a code (the DTO
 * normally catches it first).
 */
export type StatementWindow =
  | { kind: "OPEN"; today: string; asOf: string; end: Date; current: boolean }
  | {
      kind: "ACTIVITY";
      today: string;
      from: string;
      to: string;
      start: Date;
      end: Date;
      current: boolean;
    };

const pad2 = (n: number) => String(n).padStart(2, "0");
const dayOf = (y: number, m: number, d: number) => `${y}-${pad2(m)}-${pad2(d)}`;
const daysIn = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate();

/** The day after `day` ("YYYY-MM-DD"), as a calendar day. */
export function nextDay(day: string): string {
  const d = new Date(`${day}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

/**
 * The earliest `from` a period ending on `to` may start on: `to`'s next day, STATEMENT_RANGE_MAX_MONTHS months back.
 * When that month lacks the day (a 31st), the first of the month after it, so the period is never over the cap.
 */
export function earliestStatementFrom(to: string): string {
  const p = parseCalendarDay(nextDay(to));
  if (!p) throw new RangeError(`earliestStatementFrom: not a calendar day: ${to}`);
  const months = p.year * 12 + (p.month - 1) - STATEMENT_RANGE_MAX_MONTHS;
  const year = Math.floor(months / 12);
  const month = (months % 12) + 1;
  if (p.day <= daysIn(year, month)) return dayOf(year, month, p.day);
  return month === 12 ? dayOf(year + 1, 1, 1) : dayOf(year, month + 1, 1);
}

function day(value: string | undefined, field: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !parseCalendarDay(value))
    throw new BadRequestException(`${field} must be a real calendar day, YYYY-MM-DD`);
  return value;
}

function refuse(code: string, message: string, extra: Record<string, unknown> = {}): never {
  throw new BadRequestException({ code, message, ...extra });
}

export function resolveStatementWindow(
  zone: string | null,
  opts: StatementOptions,
  now: Date,
): StatementWindow {
  const kind = opts.kind ?? "OPEN";
  if (!(STATEMENT_KINDS as readonly string[]).includes(kind))
    throw new BadRequestException(`kind must be one of ${STATEMENT_KINDS.join(", ")}`);
  const asOf = day(opts.asOf, "asOf");
  const from = day(opts.from, "from");
  const to = day(opts.to, "to");
  const today = tenantTodayDay(zone, now);
  // SA-C words: no raw date in the text; `today` stays in the payload.
  const afterToday = (message: string) =>
    refuse(API_ERROR_CODES.STATEMENT_DATE_AFTER_TODAY, message, { today });

  if (kind === "OPEN") {
    if (from !== undefined || to !== undefined)
      refuse(
        API_ERROR_CODES.STATEMENT_OPTION_MISMATCH,
        "An open-invoices statement takes an as-of date, not a period.",
      );
    const asOfDay = asOf ?? today;
    if (asOfDay > today) afterToday("The date can't be after today.");
    const end = startOfLocalDay(nextDay(asOfDay), zone);
    return { kind, today, asOf: asOfDay, end, current: end.getTime() >= now.getTime() };
  }

  if (asOf !== undefined)
    refuse(
      API_ERROR_CODES.STATEMENT_OPTION_MISMATCH,
      "An activity statement takes a period, not an as-of date.",
    );
  const last = to ?? today;
  if (last > today) afterToday("The end date can't be after today.");
  const first = from ?? `${last.slice(0, 8)}01`;
  if (first > last)
    refuse(
      API_ERROR_CODES.STATEMENT_RANGE_INVERTED,
      "The start date must be on or before the end date.",
    );
  if (first < earliestStatementFrom(last))
    refuse(
      API_ERROR_CODES.STATEMENT_RANGE_TOO_LONG,
      `Choose a period of ${STATEMENT_RANGE_MAX_MONTHS} months or less.`,
      { maxMonths: STATEMENT_RANGE_MAX_MONTHS },
    );
  const start = startOfLocalDay(first, zone);
  const end = startOfLocalDay(nextDay(last), zone);
  return {
    kind,
    today,
    from: first,
    to: last,
    start,
    end,
    current: end.getTime() >= now.getTime(),
  };
}
