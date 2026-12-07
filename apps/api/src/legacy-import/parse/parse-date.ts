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
  code: "DATE_ORDER";
  declared: DateOrder;
  message: string;
}

/**
 * File-level check of the declared order against the file's own dates. A first part above 12 can
 * only be a day (day first); a second part above 12 can only be a day (month first). Evidence
 * against the declared order, or both kinds at once, is a question for a person: the file is never
 * read in a guessed order. Dates that fit both orders prove nothing and stay as declared.
 */
export function dateOrderQuestion(
  declared: DateOrder,
  cells: readonly string[],
): DateOrderQuestion | null {
  let dayFirst = 0;
  let monthFirst = 0;
  for (const raw of cells) {
    const m = SLASH_ANY_YEAR.exec(raw.trim());
    if (!m) continue;
    if (Number(m[1]) > 12) dayFirst += 1;
    else if (Number(m[2]) > 12) monthFirst += 1;
  }
  const against = declared === "MDY" ? dayFirst : monthFirst;
  if (against === 0) return null;
  const mixed = dayFirst > 0 && monthFirst > 0;
  return {
    code: "DATE_ORDER",
    declared,
    message: mixed
      ? "The dates in this file mix day first and month first, so none were read. Ask which order the file uses."
      : `This file's dates are written ${declared === "MDY" ? "day first" : "month first"}, not ${declared === "MDY" ? "month first" : "day first"} as expected, so none were read. Confirm the date order.`,
  };
}
