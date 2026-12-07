import { fromCents, toCents } from "./cents";
import { roundMoney } from "./pricing";

/**
 * SA-1551 (row 38): the money of a SET of invoices, in one place. The API's `readReceivables` reads each invoice that
 * still has a balance (one SQL statement, scalars only) and hands the rows here; every total, bucket and per-customer
 * figure is summed by `summarizeReceivables` and nowhere else. Pure: no dates, no database. The per-invoice rule
 * (`classifyInvoiceBalance` in the API) stays THE answer for one invoice.
 *
 * - Only `OWED` rows are aged and only they make `owed`; `overdue` is the owed money outside Current.
 * - `DELIVERED_NOT_INVOICED` (a DRAFT on a DELIVERED or REFUSED order) is its own figure, never aged, never owed.
 * - `OTHER_DRAFT` is a count and a total, summed into nothing.
 * - `openBalance = owed + deliveredNotInvoiced` (the statement's SA-1164 basis) is computed here and nowhere else.
 * - Unapplied credit is never subtracted from any of these (SA-1197): callers show it beside, from its own read.
 *
 * Sums run in integer cents, so 0.10 + 0.20 + 0.30 is exactly 0.60.
 */

/** The default aging interval, in days (the row 26 PDF ladder: 1-30, 31-60, 61-90, over 90). */
export const AGING_INTERVAL_DAYS = 30;

/** The aging buckets, oldest last. Pinned equal to `AGING_BUCKET_VALUES` in `@routeflow/types` by the spec. */
export const AGING_BUCKETS = ["current", "b1", "b2", "b3", "b4"] as const;
export type AgingBucket = (typeof AGING_BUCKETS)[number];

/** Pinned equal to `RECEIVABLE_KIND_VALUES` in `@routeflow/types` by the spec. */
export const RECEIVABLE_KINDS = ["OWED", "DELIVERED_NOT_INVOICED", "OTHER_DRAFT"] as const;
export type ReceivableKind = (typeof RECEIVABLE_KINDS)[number];

/** One aging bucket's day edges: `fromDay..toDay` whole days late (`toDay: null` = over the last edge). */
export interface AgingBucketRange {
  bucket: AgingBucket;
  fromDay: number;
  toDay: number | null;
}

/**
 * The ONE statement of the aging ladder's day edges: `current` = 0 (no due date, due today or not yet due: the due day
 * is grace, RF-202), then 1..N, N+1..2N, 2N+1..3N and over 3N, N = the interval. `agingBucketOf` reads it, and the API
 * builds its report columns from it, so the two cannot disagree.
 */
export function agingBucketRanges(
  intervalDays: number = AGING_INTERVAL_DAYS,
): readonly AgingBucketRange[] {
  if (!Number.isInteger(intervalDays) || intervalDays < 1)
    throw new Error(
      `agingBucketRanges: interval ${intervalDays} must be a whole number of days, at least 1`,
    );
  return [
    { bucket: "current", fromDay: 0, toDay: 0 },
    { bucket: "b1", fromDay: 1, toDay: intervalDays },
    { bucket: "b2", fromDay: intervalDays + 1, toDay: intervalDays * 2 },
    { bucket: "b3", fromDay: intervalDays * 2 + 1, toDay: intervalDays * 3 },
    { bucket: "b4", fromDay: intervalDays * 3 + 1, toDay: null },
  ];
}

/**
 * The bucket of an owed balance `daysPastDue` whole tenant days late. `null` (no due date) and 0 (due today or not
 * yet due) are `current`; the edges are `agingBucketRanges`.
 */
export function agingBucketOf(
  daysPastDue: number | null,
  intervalDays: number = AGING_INTERVAL_DAYS,
): AgingBucket {
  const ranges = agingBucketRanges(intervalDays);
  if (daysPastDue == null || !(daysPastDue > 0)) return "current";
  const hit = ranges.find((r) => r.toDay === null || daysPastDue <= r.toDay);
  return (hit ?? ranges[ranges.length - 1]).bucket;
}

/** The fields of one reader row that the money needs. */
export interface ReceivableMoneyRow {
  customerId: string;
  kind: ReceivableKind;
  /** The invoice's balance, already floored at 0 and rounded to cents by the reader. */
  balance: number;
  /** The bucket of an `OWED` row; ignored for every other kind. */
  bucket: AgingBucket | null;
}

export interface ReceivablesTotals {
  owed: number;
  overdue: number;
  deliveredNotInvoiced: number;
  openBalance: number;
}

export interface ReceivablesSummary extends ReceivablesTotals {
  /** Owed money more than one aging interval (30 days) late: every bucket past the first; never the delivered line. */
  over30: number;
  otherDrafts: { count: number; total: number };
  byBucket: Record<AgingBucket, number>;
  byCustomer: Record<string, ReceivablesTotals>;
  /** W-1503 R2w: each customer's owed balance per aging bucket (a bucket with nothing owed is absent). */
  byCustomerBucket: Record<string, Partial<Record<AgingBucket, number>>>;
}

interface CentsTotals {
  owed: number;
  overdue: number;
  delivered: number;
}

/** W-1503 R2w: a list of money figures summed in integer cents (0.10 + 0.20 is exactly 0.30). For report footers. */
export function sumMoney(values: readonly number[]): number {
  return fromCents(values.reduce((cents, v) => cents + toCents(v), 0));
}

const zero = (): CentsTotals => ({ owed: 0, overdue: 0, delivered: 0 });

function toTotals(c: CentsTotals): ReceivablesTotals {
  return {
    owed: fromCents(c.owed),
    overdue: fromCents(c.overdue),
    deliveredNotInvoiced: fromCents(c.delivered),
    openBalance: roundMoney(fromCents(c.owed) + fromCents(c.delivered)),
  };
}

export function summarizeReceivables(rows: readonly ReceivableMoneyRow[]): ReceivablesSummary {
  const all = zero();
  const buckets = Object.fromEntries(AGING_BUCKETS.map((b) => [b, 0])) as Record<
    AgingBucket,
    number
  >;
  const customers = new Map<string, CentsTotals>();
  const customerBuckets = new Map<string, Partial<Record<AgingBucket, number>>>();
  const other = { count: 0, cents: 0 };

  for (const row of rows) {
    const balance = roundMoney(row.balance);
    if (!(balance > 0)) continue; // a settled or overpaid invoice never lowers another (each is clamped at 0)
    const cents = toCents(balance);
    if (row.kind === "OTHER_DRAFT") {
      other.count += 1;
      other.cents += cents;
      continue;
    }
    const mine = customers.get(row.customerId) ?? zero();
    customers.set(row.customerId, mine);
    if (row.kind === "DELIVERED_NOT_INVOICED") {
      all.delivered += cents;
      mine.delivered += cents;
      continue;
    }
    if (row.kind !== "OWED")
      throw new Error(`summarizeReceivables: unknown kind ${String(row.kind)}`);
    const bucket = row.bucket ?? "current";
    if (!(AGING_BUCKETS as readonly string[]).includes(bucket))
      throw new Error(`summarizeReceivables: unknown bucket ${String(bucket)}`);
    all.owed += cents;
    mine.owed += cents;
    buckets[bucket] += cents;
    const mineByBucket = customerBuckets.get(row.customerId) ?? {};
    customerBuckets.set(row.customerId, mineByBucket);
    mineByBucket[bucket] = (mineByBucket[bucket] ?? 0) + cents;
    if (bucket !== "current") {
      all.overdue += cents;
      mine.overdue += cents;
    }
  }

  return {
    ...toTotals(all),
    over30: fromCents(buckets.b2 + buckets.b3 + buckets.b4),
    otherDrafts: { count: other.count, total: fromCents(other.cents) },
    byBucket: Object.fromEntries(AGING_BUCKETS.map((b) => [b, fromCents(buckets[b])])) as Record<
      AgingBucket,
      number
    >,
    byCustomer: Object.fromEntries([...customers].map(([id, c]) => [id, toTotals(c)])),
    byCustomerBucket: Object.fromEntries(
      [...customerBuckets].map(([id, b]) => [
        id,
        Object.fromEntries(Object.entries(b).map(([k, v]) => [k, fromCents(v as number)])),
      ]),
    ),
  };
}
