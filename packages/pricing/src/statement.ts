import { fromCents, toCents } from "./cents";
import { roundMoney } from "./pricing";
import {
  AGING_BUCKETS,
  AGING_INTERVAL_DAYS,
  agingBucketOf,
  type ReceivableKind,
} from "./receivables";

/**
 * W-1475 (backlog row 09): the money of a customer statement, in one place. The API reads every balance through the
 * SA-1551 receivables reader and hands the rows here; how they group, every section total, `totalDue`, `overdue` and
 * the activity ledger are computed by these functions and nowhere else. Pure: no clock, no database, no zone (the
 * API's `resolveStatementWindow` owns days and instants). Sums run in integer cents.
 *
 * - Two groupings (owner 11-29), one per business (policy `invoicing.statementGrouping`): `status` (Unpaid, Partly
 *   paid, Paid, and "Open from before" the period on an activity statement) or `aging` (`agingBucketOf`'s ladder,
 *   "Not sent yet" for delivered drafts, Paid).
 * - The statement basis is the reader's `openBalance` (owed + delivered, not invoiced; owner 11-18, SA-1551 section 4):
 *   `totalDue` is the sum of every section's remaining balance and equals it to the cent.
 * - A delivered draft is never overdue and never in an aging bucket. Unapplied credit is never subtracted (SA-1197).
 * - `statementLedger` throws rather than print an unnamed residual line.
 */

/** Pinned equal to `STATEMENT_KIND_VALUES` in `@routeflow/types` by the spec. */
export const STATEMENT_KINDS = ["OPEN", "ACTIVITY"] as const;
export type StatementKind = (typeof STATEMENT_KINDS)[number];

/** Pinned equal to `STATEMENT_GROUPING_VALUES` in `@routeflow/types` by the spec. */
export const STATEMENT_GROUPINGS = ["status", "aging"] as const;
export type StatementGrouping = (typeof STATEMENT_GROUPINGS)[number];

/** The longest activity period, in months (owner Q7a, 11-30). */
export const STATEMENT_RANGE_MAX_MONTHS = 13;

/** Each grouping's sections, in print order. Their union is pinned to `STATEMENT_SECTION_KEY_VALUES` by the spec. */
export const STATEMENT_SECTION_KEYS = {
  status: ["unpaid", "partly_paid", "paid", "open_before"],
  aging: [...AGING_BUCKETS, "not_sent", "paid"],
} as const;
export type StatementSectionKey =
  (typeof STATEMENT_SECTION_KEYS.status)[number] | (typeof STATEMENT_SECTION_KEYS.aging)[number];

export type StatusGroup = "unpaid" | "partly_paid" | "paid";

const finite = (value: number, name: string): number => {
  if (typeof value !== "number" || !Number.isFinite(value))
    throw new RangeError(`statement: ${name} is not a number (${String(value)})`);
  return value;
};

/**
 * The status group of one invoice from its balance against its total, never from a stored status: an invoice is paid
 * when nothing remains (credits count as paid, an overpaid one too), unpaid when nothing was taken off, partly paid
 * otherwise. Both figures are rounded to the cent first, so float noise is not "partly paid".
 */
export function statusGroupOf(total: number, balance: number): StatusGroup {
  const t = roundMoney(finite(total, "total"));
  const b = roundMoney(finite(balance, "balance"));
  if (b <= 0) return "paid";
  return b < t ? "partly_paid" : "unpaid";
}

/** The fields of one statement row that the grouping and the money need. Callers add their own (number, dates). */
export interface StatementRow {
  invoiceId: string;
  /** `OWED` or `DELIVERED_NOT_INVOICED`; an `OTHER_DRAFT` is never on a statement. */
  kind: ReceivableKind;
  /** The invoice's issue day, "YYYY-MM-DD". */
  issueDay: string;
  /** The invoice total (today's: totals have no history, W-1475 A4). */
  total: number;
  /** Paid and credited at the statement's moment. */
  paid: number;
  /** Remaining at the statement's moment, clamped at 0 by the reader. */
  balance: number;
  /** Whole tenant days past due on the statement's day (0 = not late). Ignored for a delivered draft. */
  daysPastDue: number;
}

export interface StatementSectionTotals {
  original: number;
  paid: number;
  remaining: number;
}

export interface StatementSection<R extends StatementRow = StatementRow> {
  key: StatementSectionKey;
  rows: R[];
  totals: StatementSectionTotals;
}

export interface StatementSections<R extends StatementRow = StatementRow> {
  grouping: StatementGrouping;
  /** Non-empty sections only, in the grouping's print order; every row is in exactly one. */
  sections: StatementSection<R>[];
  /** Σ sections' remaining: the statement's "Total amount due" (= the reader's `openBalance`). */
  totalDue: number;
  /** Σ remaining of owed rows that are late on the statement's day; a delivered draft never counts. */
  overdue: number;
}

export interface StatementSectionsOptions {
  kind: StatementKind;
  /** `ACTIVITY` only, required there: the period's first day, "YYYY-MM-DD". Older open rows go to `open_before`. */
  fromDay?: string;
  /** The aging interval in days (30 by default); moves bucket edges only. */
  intervalDays?: number;
}

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

function sectionOf(
  row: StatementRow,
  grouping: StatementGrouping,
  opts: StatementSectionsOptions,
  intervalDays: number,
): StatementSectionKey {
  const settled = roundMoney(row.balance) <= 0;
  const delivered = row.kind === "DELIVERED_NOT_INVOICED";
  switch (grouping) {
    case "status":
      if (!settled && opts.kind === "ACTIVITY" && row.issueDay < (opts.fromDay as string))
        return "open_before";
      if (settled) return "paid";
      return delivered ? "unpaid" : statusGroupOf(row.total, row.balance); // B5: a delivered draft is Unpaid
    case "aging":
      if (settled) return "paid";
      return delivered ? "not_sent" : agingBucketOf(row.daysPastDue, intervalDays);
    default: {
      const never: never = grouping;
      throw new Error(`statementSections: unknown grouping ${String(never)}`);
    }
  }
}

/**
 * Groups a statement's rows into sections with bold totals. Rows keep the caller's order inside a section. Throws on
 * a row a statement never lists (an `OTHER_DRAFT`), a negative figure, or a balance above the invoice total.
 */
export function statementSections<R extends StatementRow>(
  rows: readonly R[],
  grouping: StatementGrouping,
  opts: StatementSectionsOptions,
): StatementSections<R> {
  if (!(STATEMENT_GROUPINGS as readonly string[]).includes(grouping))
    throw new Error(`statementSections: unknown grouping ${String(grouping)}`);
  if (opts.kind === "ACTIVITY" ? !ISO_DAY.test(opts.fromDay ?? "") : opts.fromDay !== undefined)
    throw new Error(
      `statementSections: an ACTIVITY statement needs fromDay as YYYY-MM-DD, an OPEN one takes none (got ${String(opts.fromDay)})`,
    );
  const intervalDays = opts.intervalDays ?? AGING_INTERVAL_DAYS;
  agingBucketOf(null, intervalDays); // refuses a bad interval before any row

  const order = STATEMENT_SECTION_KEYS[grouping] as readonly StatementSectionKey[];
  const byKey = new Map<
    StatementSectionKey,
    { rows: R[]; original: number; paid: number; remaining: number }
  >();
  let overdueCents = 0;

  for (const row of rows) {
    if (row.kind !== "OWED" && row.kind !== "DELIVERED_NOT_INVOICED")
      throw new Error(
        `statementSections: a ${String(row.kind)} row is never on a statement (${row.invoiceId})`,
      );
    for (const [name, value] of [
      ["total", row.total],
      ["paid", row.paid],
      ["balance", row.balance],
    ] as const)
      if (finite(value, name) < 0)
        throw new RangeError(
          `statementSections: ${name} of ${row.invoiceId} is negative (${value})`,
        );
    const original = toCents(row.total);
    const remaining = toCents(row.balance);
    if (remaining > original)
      throw new RangeError(
        `statementSections: the balance of ${row.invoiceId} (${row.balance}) is above its total (${row.total})`,
      );

    const key = sectionOf(row, grouping, opts, intervalDays);
    const section = byKey.get(key) ?? { rows: [], original: 0, paid: 0, remaining: 0 };
    byKey.set(key, section);
    section.rows.push(row);
    section.original += original;
    section.paid += toCents(row.paid);
    section.remaining += remaining;
    if (row.kind === "OWED" && remaining > 0 && row.daysPastDue > 0) overdueCents += remaining;
  }

  const sections = order.flatMap((key): StatementSection<R>[] => {
    const s = byKey.get(key);
    if (!s) return []; // an empty section is never sent
    return [
      {
        key,
        rows: s.rows,
        totals: {
          original: fromCents(s.original),
          paid: fromCents(s.paid),
          remaining: fromCents(s.remaining),
        },
      },
    ];
  });
  const dueCents = [...byKey.values()].reduce((n, s) => n + s.remaining, 0);
  return { grouping, sections, totalDue: fromCents(dueCents), overdue: fromCents(overdueCents) };
}

/**
 * The lines of an activity statement, each a dated event with a positive amount; the sign is the kind's:
 * an invoice, a returned payment and an overpayment add; a payment, a credit applied and a write-off subtract.
 */
export const STATEMENT_LEDGER_KINDS = [
  "invoice",
  "payment",
  "credit",
  "returned_payment",
  "written_off",
  "overpaid",
] as const;
export type StatementLedgerKind = (typeof STATEMENT_LEDGER_KINDS)[number];

const LEDGER_SIGN = {
  invoice: 1,
  payment: -1,
  credit: -1,
  returned_payment: 1,
  written_off: -1,
  overpaid: 1,
} as const satisfies Record<StatementLedgerKind, 1 | -1>;

export interface StatementLedgerEvent {
  kind: StatementLedgerKind;
  /** The event's amount, never negative: the kind gives the sign. */
  amount: number;
}

export type StatementLedgerLine<E extends StatementLedgerEvent> = E & {
  /** `amount` with the kind's sign */
  signed: number;
  /** the running balance after this line */
  balance: number;
};

export interface StatementLedger<E extends StatementLedgerEvent = StatementLedgerEvent> {
  opening: number;
  charges: number;
  payments: number;
  credits: number;
  adjustments: { returnedPayments: number; writtenOff: number; overpaid: number };
  closing: number;
  lines: StatementLedgerLine<E>[];
}

/** The activity ledger did not add up: `opening` + the lines ≠ `closing`. The API answers 500, never a plug line. */
export class StatementLedgerMismatchError extends Error {
  constructor(
    readonly closing: number,
    readonly computed: number,
  ) {
    super(
      `statementLedger: opening plus the lines is ${computed}, not the closing balance ${closing}`,
    );
    this.name = "StatementLedgerMismatchError";
  }
}

/**
 * Builds an activity statement's ledger: lines in the caller's order with a running balance, and the totals by kind.
 * Throws `StatementLedgerMismatchError` unless opening + Σ signed lines equals `closing` to the cent: there is no
 * unnamed residual, so a gap is a bug to find, never a line on a customer's document.
 */
export function statementLedger<E extends StatementLedgerEvent>(input: {
  opening: number;
  closing: number;
  events: readonly E[];
}): StatementLedger<E> {
  const byKind = Object.fromEntries(STATEMENT_LEDGER_KINDS.map((k) => [k, 0])) as Record<
    StatementLedgerKind,
    number
  >;
  let running = toCents(input.opening);
  const lines = input.events.map((event) => {
    if (!(STATEMENT_LEDGER_KINDS as readonly string[]).includes(event.kind))
      throw new Error(`statementLedger: unknown line kind ${String(event.kind)}`);
    const cents = toCents(event.amount); // refuses a negative or non-number amount
    byKind[event.kind] += cents;
    const signed = LEDGER_SIGN[event.kind] * cents;
    running += signed;
    return { ...event, signed: fromCents(signed), balance: fromCents(running) };
  });
  const closing = toCents(input.closing);
  if (running !== closing)
    throw new StatementLedgerMismatchError(fromCents(closing), fromCents(running));
  return {
    opening: fromCents(toCents(input.opening)),
    charges: fromCents(byKind.invoice),
    payments: fromCents(byKind.payment),
    credits: fromCents(byKind.credit),
    adjustments: {
      returnedPayments: fromCents(byKind.returned_payment),
      writtenOff: fromCents(byKind.written_off),
      overpaid: fromCents(byKind.overpaid),
    },
    closing: fromCents(closing),
    lines,
  };
}
