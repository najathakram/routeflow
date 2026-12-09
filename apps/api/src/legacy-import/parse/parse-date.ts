// The one date reader for the legacy-import parsers (W-1437 PR-2, S6). A caller declares its field
// order; a slash date is never read in an order the file did not declare, and a 2-digit year or an
// impossible day is refused, never repaired. yyyy-mm-dd carries its own order.

export type DateOrder = "MDY" | "DMY";
export type DateRefusal = "EMPTY" | "NOT_A_DATE" | "TWO_DIGIT_YEAR" | "IMPOSSIBLE_DAY";
export type DateParse = { ok: true; iso: string } | { ok: false; reason: DateRefusal };

const SLASH = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/;
const SLASH_ANY_YEAR = /^(\d{1,2})\/(\d{1,2})\/(?:\d{4}|\d{2})(?:\s+\d{1,2}:\d{2}(?::\d{2})?)?$/;
const SLASH_SHORT = /^\d{1,2}\/\d{1,2}\/\d{2}$/;
const ISO = /^(\d{4})-(\d{2})-(\d{2})$/;

function calendarDay(y: number, m: number, d: number): DateParse {
  const t = new Date(Date.UTC(y, m - 1, d));
  if (t.getUTCFullYear() !== y || t.getUTCMonth() !== m - 1 || t.getUTCDate() !== d) {
    return { ok: false, reason: "IMPOSSIBLE_DAY" };
  }
  const pad = (n: number, w: number) => String(n).padStart(w, "0");
  return { ok: true, iso: `${pad(y, 4)}-${pad(m, 2)}-${pad(d, 2)}` };
}

export function parseDate(raw: string, order: DateOrder): DateParse {
  const s = raw.trim();
  if (s === "") return { ok: false, reason: "EMPTY" };
  const iso = ISO.exec(s);
  if (iso) return calendarDay(Number(iso[1]), Number(iso[2]), Number(iso[3]));
  if (SLASH_SHORT.test(s)) return { ok: false, reason: "TWO_DIGIT_YEAR" };
  const us = SLASH.exec(s);
  if (!us) return { ok: false, reason: "NOT_A_DATE" };
  const [a, b, year] = [Number(us[1]), Number(us[2]), Number(us[3])];
  return order === "MDY" ? calendarDay(year, a, b) : calendarDay(year, b, a);
}

export interface DateOrderQuestion {
  /** DATE_ORDER: choosing can answer it. DATE_ORDER_CONFLICT: the file contradicts itself, choosing cannot help. */
  code: "DATE_ORDER" | "DATE_ORDER_CONFLICT";
  declared: DateOrder;
  message: string;
}

/** The allow-list for a staff-chosen order (validated at the edge, never trusted as free text). */
export const DATE_ORDERS = ["MDY", "DMY"] as const;

/** Untrusted input (a request body, job data) is allow-listed again where it is used. */
export function allowedDateOrder(v: unknown): DateOrder | undefined {
  return (DATE_ORDERS as readonly unknown[]).includes(v) ? (v as DateOrder) : undefined;
}

/** A file that is day-first in some rows and month-first in others: no choice can fix it. */
export const DATE_ORDER_CONFLICT_MESSAGE =
  "The dates contradict each other: some can only be day-first and others only month-first; check the file. Nothing of this file was stored.";

/** Why a file the data cannot settle is not read: the one sentence a staff member answers. */
export const DATE_ORDER_ASK =
  "The dates could be day-first or month-first; choose the order. Nothing of this file was stored.";

/**
 * File-level check of the order against the file's own dates. A first part above 12 can only be a
 * day (day first); a second part above 12 can only be a day (month first). `chosen` is the order a
 * person picked; without it the adapter's `declared` order is only the default the question offers,
 * never applied by itself. The file is asked about when its days contradict the order in force, mix
 * both orders, or are all 12 or less (the data cannot decide). A decisive file that agrees with
 * `declared` is read as declared. Cells may carry a trailing time and a 2-digit year; both count.
 */
export function dateOrderQuestion(
  declared: DateOrder,
  cells: readonly string[],
  chosen?: DateOrder | null,
): DateOrderQuestion | null {
  let dayFirst = 0;
  let monthFirst = 0;
  let either = 0;
  for (const raw of cells) {
    const m = SLASH_ANY_YEAR.exec(raw.trim());
    if (!m) continue;
    if (Number(m[1]) > 12) dayFirst += 1;
    else if (Number(m[2]) > 12) monthFirst += 1;
    else either += 1;
  }
  const order = chosen ?? declared;
  const against = order === "MDY" ? dayFirst : monthFirst;
  const agrees = order === "MDY" ? monthFirst : dayFirst;
  if (against > 0 && agrees > 0) {
    return { code: "DATE_ORDER_CONFLICT", declared, message: DATE_ORDER_CONFLICT_MESSAGE };
  }
  if (against > 0) {
    return {
      code: "DATE_ORDER",
      declared,
      message: `This file's dates are written ${order === "MDY" ? "day first" : "month first"}, not ${order === "MDY" ? "month first" : "day first"} as expected, so none were read. Confirm the date order.`,
    };
  }
  if (!chosen && agrees === 0 && either > 0) {
    return { code: "DATE_ORDER", declared, message: DATE_ORDER_ASK };
  }
  return null;
}
