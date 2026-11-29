/**
 * SA-1304 Y2 (W-1433): the ONE home for subscription term money, a month or a year.
 *
 * Owner sentence (the run-rate rule): "A yearly plan paid online counts in MRR as one twelfth of each
 * yearly line it was charged, rounded to the cent, with a discount as its own line."
 *
 * What lives here, so api, web and mobile never re-derive it:
 *  - the yearly price rule (`annualFromMonthly`, ten months) and the add-on price per term (`addonCyclePrice`);
 *  - the proration of a term (`prorateTerm`, `prorateDaily`), `periodMonths` and `termDaysBetween`;
 *  - the saving of a year over twelve months (`yearSaving`), the one source for the chooser, the site and the emails;
 *  - the run-rate (MRR) helpers: `isRunRateYearly`, `monthlyRunRate`, `runRateDelta`.
 *
 * Pure: no DB, no provider. Every monetary value goes through `roundMoney`, never `qty * price` unrounded.
 * Y2 adds no schema: `annualPriceSnapshot` arrives in Y4a. Until then every row is MONTHLY by construction and
 * callers pass {@link NO_SNAPSHOT_BEFORE_Y4A}.
 */

import { roundMoney } from "./pricing";

/** The length of one billed term, as the provider names it. */
export type TermInterval = "month" | "year";

/** What a Prisma `Decimal` offers that the run-rate needs (this package never imports the client). */
export interface DecimalLike {
  toNumber(): number;
}

/** The ONE annual-from-monthly rule: ten months, whole cents (33.33 x 10 is 333.29999999999995 unrounded). */
export function annualFromMonthly(monthly: number): number {
  return roundMoney(monthly * 10);
}

/** The price of one add-on unit for one term: its monthly price, or ten months of it for a year. */
export function addonCyclePrice(monthly: number, interval: TermInterval): number {
  return interval === "year" ? annualFromMonthly(monthly) : roundMoney(monthly);
}

/** Whole-day count between two instants (UTC, ceil), never negative. */
export function termDaysBetween(from: Date, to: Date): number {
  const ms = to.getTime() - from.getTime();
  return Math.max(0, Math.ceil(ms / (24 * 60 * 60 * 1000)));
}

/**
 * The ONE proration core: `roundMoney(amount x daysRemaining / daysInTerm)`, with `daysRemaining` clamped to
 * [0, daysInTerm] and a term of 0 or less giving 0. `prorateDaily` and `prorateTerm` both run it, so a monthly line
 * and a yearly term can never disagree by a part-day (SA-1304 A4, T30).
 */
export function prorateDays(amount: number, daysRemaining: number, daysInTerm: number): number {
  if (!(daysInTerm > 0)) return 0;
  const d = Math.max(0, Math.min(daysRemaining, daysInTerm));
  return roundMoney((amount * d) / daysInTerm);
}

/**
 * Daily proration: the charge for the REMAINING days of the current cycle when a
 * line is added mid-cycle. `roundMoney(monthly x daysRemaining / daysInCycle)`.
 * daysRemaining is clamped to [0, daysInCycle]; a non-positive cycle yields 0.
 *
 * Reference (30-day cycle, 16 days remaining): SEAT $12 -> $6.40, ROUTE $15 -> $8.00,
 * REGULATED $39 -> $20.80.
 */
export function prorateDaily(monthly: number, daysRemaining: number, daysInCycle: number): number {
  return prorateDays(monthly, daysRemaining, daysInCycle);
}

/**
 * The share of a term still to run, in whole UTC days (never a time ratio): `daysRemaining` is
 * `termDaysBetween(now, termEnd)` and `daysInTerm` is `termDaysBetween(termStart, termEnd)`, then the shared core.
 * A term of no length, or `now` at or past the end, is 0. T6: 500 with 10 of 365 days left is 13.70.
 */
export function prorateTerm(amount: number, termStart: Date, termEnd: Date, now: Date): number {
  return prorateDays(amount, termDaysBetween(now, termEnd), termDaysBetween(termStart, termEnd));
}

/**
 * How many MONTHLY charges a non-annual billing period covers (SA-383, #2187):
 * `max(1, round(days / (365.25 / 12)))`. A 90-day manual row is 3 months, 180 is 6;
 * any 28-31-day period or calendar month is 1, so monthly proration is unchanged.
 * The ANNUAL cycle never uses this: it is priced by {@link annualFromMonthly} (10-for-12).
 */
export function periodMonths(start: Date, end: Date): number {
  const days = (end.getTime() - start.getTime()) / (24 * 60 * 60 * 1000);
  return Math.max(1, Math.round(days / (365.25 / 12)));
}

/**
 * What a year saves over twelve months of the monthly price: `12 x monthly - chargedYear`, whole cents.
 * Hidden (`null`) at zero or below, so a year that is not cheaper never shows a saving, and a negative one is never shown.
 */
export function yearSaving(monthly: number, chargedYear: number): number | null {
  const saving = roundMoney(12 * monthly - chargedYear);
  return saving > 0 ? saving : null;
}

// ── the run-rate (MRR) helpers ───────────────────────────────────────────────────────────────────

/** One add-on row as the run-rate reads it: its MONTHLY snapshot and its quantity. */
export interface RunRateAddon {
  priceSnapshot: unknown;
  quantity: number;
}

/**
 * The subscription row as the run-rate reads it. `annualPriceSnapshot` is REQUIRED (never optional): a narrow
 * select that omits it is a compile error, so no caller can price a yearly row as monthly by forgetting the column (N4).
 * `null` is a MONTHLY row.
 */
export interface RunRateRow {
  basePriceSnapshot: unknown;
  discount?: unknown;
  annualPriceSnapshot: DecimalLike | number | null;
}

/** A subscription row with the add-ons that were billed beside it, the unit {@link runRateDelta} compares. */
export interface RunRateState {
  row: RunRateRow;
  addons?: readonly RunRateAddon[];
}

/**
 * Y2 only: every row is MONTHLY by construction until Y4a adds `TenantSubscription.annualPriceSnapshot`, so the
 * narrow selects that cannot read the column pass this. Y4a DELETES this constant; tsc then fails at every site that
 * has not switched to the real column select, so a yearly row can never count as monthly in MRR by a silent `null`.
 * Referenced only at the sites `no-snapshot-before-y4a.pin.spec.ts` lists, and in specs.
 */
export const NO_SNAPSHOT_BEFORE_Y4A = null;

/**
 * A row object that lacks `annualPriceSnapshot` entirely: a select that omitted the key (the type makes this a compile
 * error, so it only happens through an untyped or `as any` row). It is a programming error, never a MONTHLY row.
 */
export class RunRateRowError extends Error {
  readonly code = "RUN_RATE_SNAPSHOT_MISSING" as const;

  constructor() {
    super(
      "RUN_RATE_SNAPSHOT_MISSING: the subscription row has no annualPriceSnapshot key; its select omitted it, so the run-rate cannot tell a monthly row from a yearly one.",
    );
    this.name = "RunRateRowError";
  }
}

/** A row counts as a yearly plan when its year figure is stored. A missing key throws {@link RunRateRowError}. */
export function isRunRateYearly(row: RunRateRow): boolean {
  if (row.annualPriceSnapshot === undefined) throw new RunRateRowError();
  return row.annualPriceSnapshot !== null;
}

function numberOrZero(value: unknown): number {
  return value != null ? Number(value) : 0;
}

/**
 * The monthly run-rate (MRR contribution) of one subscription row and its billable add-ons.
 *
 * A MONTHLY row is `roundMoney(base - discount + sum(add-on price x qty))`, today's `priceSubscription` byte for byte.
 * A yearly row sums lines, each rounded to the cent on its own:
 *  - base: `roundMoney(annualPriceSnapshot / 12)`;
 *  - each add-on: `roundMoney(addonCyclePrice(monthly, "year") x qty / 12)`, the quantity applied before rounding;
 *  - the discount as its own line, `roundMoney(annualFromMonthly(discount) / 12)`, subtracted.
 */
export function monthlyRunRate(row: RunRateRow, addons: readonly RunRateAddon[] = []): number {
  const discount = Number(row.discount ?? 0);
  if (!isRunRateYearly(row)) {
    const base = row.basePriceSnapshot != null ? Number(row.basePriceSnapshot) : 0;
    const addonSum = addons.reduce(
      (sum, a) => sum + (a.priceSnapshot != null ? Number(a.priceSnapshot) : 0) * a.quantity,
      0,
    );
    return roundMoney(base - discount + addonSum);
  }
  const annual = row.annualPriceSnapshot as DecimalLike | number;
  const baseLine = roundMoney((typeof annual === "number" ? annual : annual.toNumber()) / 12);
  const addonLines = addons.map((a) =>
    roundMoney((addonCyclePrice(numberOrZero(a.priceSnapshot), "year") * a.quantity) / 12),
  );
  const discountLine = roundMoney(annualFromMonthly(discount) / 12);
  return roundMoney(baseLine + addonLines.reduce((sum, line) => sum + line, 0) - discountLine);
}

/** The signed change in the monthly run-rate between two states of one tenant, whole cents. */
export function runRateDelta(before: RunRateState, after: RunRateState): number {
  return roundMoney(
    monthlyRunRate(after.row, after.addons ?? []) - monthlyRunRate(before.row, before.addons ?? []),
  );
}
