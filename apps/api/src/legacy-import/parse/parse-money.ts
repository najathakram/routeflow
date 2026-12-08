import { isWholeCents } from "@routeflow/pricing";

// Strict number reads for the legacy-import parsers (SA-1295 A2 C4, T55). This is NOT
// import/parse-import-number.ts and never calls it: that reader is lenient on purpose.

export type NumberRefusal =
  | "EMPTY"
  | "NOT_A_NUMBER"
  | "TOO_MANY_DECIMALS"
  | "TRAILING_SIGN"
  | "EXPONENT"
  | "NOT_FINITE"
  | "NOT_WHOLE_CENTS"
  | "OUT_OF_RANGE";

export type NumberParse = { ok: true; value: number } | { ok: false; reason: NumberRefusal };

const EXPONENT = /^[\s$+()-]*[\d.,]*\d[\d.,]*[eE][+-]?\d+\)?$/;
const TRAILING_SIGN = /[\d.][+-]$/;
const BODY = /^(\d{1,3}(?:,\d{3})+|\d+)?(?:\.(\d+))?$/;
const MAX_CENTS_VALUE = Number.MAX_SAFE_INTEGER / 100;

function parseStrict(raw: string, maxDecimals: number): NumberParse {
  let s = raw.trim();
  if (s === "") return { ok: false, reason: "EMPTY" };
  if (EXPONENT.test(s)) return { ok: false, reason: "EXPONENT" };
  if (TRAILING_SIGN.test(s)) return { ok: false, reason: "TRAILING_SIGN" };

  let negative = false;
  const paren = /^\((.*)\)$/.exec(s);
  if (paren) {
    negative = true;
    s = paren[1].trim();
  }
  const lead = /^([+-]?)\$?(.*)$/.exec(s);
  if (!lead) return { ok: false, reason: "NOT_A_NUMBER" };
  // A double sign such as "(-5)" is refused, never read as -5 (R-176 F3).
  if (paren && lead[1] !== "") return { ok: false, reason: "NOT_A_NUMBER" };
  if (lead[1] === "-") negative = true;
  s = lead[2];

  const body = BODY.exec(s);
  if (!body || (body[1] === undefined && body[2] === undefined)) {
    return { ok: false, reason: "NOT_A_NUMBER" };
  }
  const decimals = body[2]?.length ?? 0;
  if (decimals > maxDecimals) return { ok: false, reason: "TOO_MANY_DECIMALS" };

  const digits = `${(body[1] ?? "0").replace(/,/g, "")}.${body[2] ?? "0"}`;
  const magnitude = Number(digits);
  if (!Number.isFinite(magnitude)) return { ok: false, reason: "NOT_FINITE" };
  const value = negative ? -magnitude : magnitude;
  return { ok: true, value: value === 0 ? 0 : value };
}

/**
 * A money cell: at most 2 decimals, no trailing sign, no exponent, parentheses mean negative,
 * thousands commas and a leading "$" allowed. Never rounds a refused value into acceptance. A magnitude at or above
 * `limit` is refused (OUT_OF_RANGE): the default is what a Decimal(12,2) column holds, the largest money column staged.
 */
export const MONEY_TOTAL_LIMIT = 1e10; // Decimal(12,2): 10 integer digits
export const MONEY_UNIT_PRICE_LIMIT = 1e8; // Decimal(12,4): 8 integer digits
export function parseMoney(raw: string, limit: number = MONEY_TOTAL_LIMIT): NumberParse {
  const r = parseStrict(raw, 2);
  if (!r.ok) return r;
  if (Math.abs(r.value) > MAX_CENTS_VALUE || !isWholeCents(r.value)) {
    return { ok: false, reason: "NOT_WHOLE_CENTS" };
  }
  if (Math.abs(r.value) >= limit) return { ok: false, reason: "OUT_OF_RANGE" };
  return r;
}

/**
 * A unit-price cell: same grammar, up to 4 decimals (the Decimal(12,4) the staged line stores), read exactly. A fifth
 * decimal is refused, never rounded. Only the Total column stays at whole cents.
 */
export const UNIT_PRICE_DECIMALS = 4;
export function parseUnitPrice(raw: string): NumberParse {
  const r = parseStrict(raw, UNIT_PRICE_DECIMALS);
  if (r.ok && Math.abs(r.value) >= MONEY_UNIT_PRICE_LIMIT)
    return { ok: false, reason: "OUT_OF_RANGE" };
  return r;
}

/**
 * A quantity cell: same grammar, up to 3 decimals (the Decimal(14,3) the staged line stores), negative allowed. A finer
 * quantity is refused, never rounded by the database, so what is hashed is what is stored (R-402 m4).
 */
export const QUANTITY_DECIMALS = 3;
/** Decimal(14,3) holds 11 integer digits: a magnitude of 1e11 or more is an insert error, so it is refused here. */
export const QUANTITY_MAGNITUDE_LIMIT = 1e11;
export function parseQuantity(raw: string): NumberParse {
  const r = parseStrict(raw, QUANTITY_DECIMALS);
  if (r.ok && Math.abs(r.value) >= QUANTITY_MAGNITUDE_LIMIT) {
    return { ok: false, reason: "OUT_OF_RANGE" };
  }
  return r;
}
