import type { StatementGrouping, StatementKind, StatementSectionTotals } from "@routeflow/types";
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
 * - `statementLedger` derives the opening from the same dated, today-total events as the period's lines (a restated
 *   opening, W-1475 A4), so every period foots by construction; a gap left over is a code bug, refused with a coded
 *   `StatementLedgerError`, never printed as an unnamed residual line.
 * - The kind, grouping and totals types are `@routeflow/types`' (L-072); the value lists here are pinned equal to its
 *   `*_VALUES` by the spec. The API reads the lists from this built package because it never value-imports
 *   `@routeflow/types` (L-261).
 */

/** Pinned equal to `STATEMENT_KIND_VALUES` in `@routeflow/types` by the spec. */
export const STATEMENT_KINDS = ["OPEN", "ACTIVITY"] as const satisfies readonly StatementKind[];

/** Pinned equal to `STATEMENT_GROUPING_VALUES` in `@routeflow/types` by the spec. */
export const STATEMENT_GROUPINGS = [
  "status",
  "aging",
] as const satisfies readonly StatementGrouping[];

/** The longest activity period, in months (owner Q7a, 11-30). */
export const STATEMENT_RANGE_MAX_MONTHS = 13;

/** Each grouping's sections, in print order. Their union is pinned to `STATEMENT_SECTION_KEY_VALUES` by the spec. */
export const STATEMENT_SECTION_KEYS = {
  status: ["unpaid", "partly_paid", "not_sent", "paid", "open_before"],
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
  /** Paid and credited at the statement's moment; above `total` only on an overpaid row (balance 0). */
  paid: number;
  /** Remaining at the statement's moment, clamped at 0 by the reader. `paid + balance = total` while it is open. */
  balance: number;
  /** Whole tenant days past due on the statement's day (0 = not late). Ignored for a delivered draft. */
  daysPastDue: number;
}

/** A row as a statement prints it: the caller's row plus its printed Paid and any excess. */
export type StatementSectionRow<R extends StatementRow> = R & {
  /** What the Paid column prints: `total - balance`, never above the invoice total. */
  paidShown: number;
  /** Paid above the total (an overpayment), shown as credit; 0 on every other row. */
  overpaid: number;
};

export interface StatementSection<R extends StatementRow = StatementRow> {
  key: StatementSectionKey;
  rows: StatementSectionRow<R>[];
  /** original - paid = remaining in every section, to the cent. */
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
  /** Σ overpayments: shown as credit, never subtracted from `totalDue` (SA-1197). */
  overpaid: number;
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
      if (!settled && delivered) return "not_sent"; // B5: a delivered draft is never Unpaid, in any period
      if (!settled && opts.kind === "ACTIVITY" && row.issueDay < (opts.fromDay as string))
        return "open_before";
      if (settled) return "paid";
      return statusGroupOf(row.total, row.balance);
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
 * an unknown kind or grouping, a row a statement never lists (an `OTHER_DRAFT`), a figure that is negative or not a
 * number, or a row whose columns do not foot (`paid + balance = total`, or `balance = 0` and `paid >= total`).
 */
export function statementSections<R extends StatementRow>(
  rows: readonly R[],
  grouping: StatementGrouping,
  opts: StatementSectionsOptions,
): StatementSections<R> {
  if (!(STATEMENT_GROUPINGS as readonly string[]).includes(grouping))
    throw new Error(`statementSections: unknown grouping ${String(grouping)}`);
  if (!(STATEMENT_KINDS as readonly string[]).includes(opts.kind))
    throw new Error(`statementSections: unknown kind ${String(opts.kind)}`);
  if (opts.kind === "ACTIVITY" ? !ISO_DAY.test(opts.fromDay ?? "") : opts.fromDay !== undefined)
    throw new Error(
      `statementSections: an ACTIVITY statement needs fromDay as YYYY-MM-DD, an OPEN one takes none (got ${String(opts.fromDay)})`,
    );
  const intervalDays = opts.intervalDays ?? AGING_INTERVAL_DAYS;
  agingBucketOf(null, intervalDays); // refuses a bad interval before any row

  const order = STATEMENT_SECTION_KEYS[grouping] as readonly StatementSectionKey[];
  const byKey = new Map<
    StatementSectionKey,
    { rows: StatementSectionRow<R>[]; original: number; paid: number; remaining: number }
  >();
  let overdueCents = 0;
  let overpaidCents = 0;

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
    finite(row.daysPastDue, "daysPastDue");
    const original = toCents(row.total);
    const remaining = toCents(row.balance);
    const paid = toCents(row.paid);
    if (remaining > original)
      throw new RangeError(
        `statementSections: the balance of ${row.invoiceId} (${row.balance}) is above its total (${row.total})`,
      );
    // Open: paid + balance = total exactly. Settled: paid >= total, and the excess is an overpayment (credit).
    if (remaining > 0 ? paid + remaining !== original : paid < original)
      throw new RangeError(
        `statementSections: the columns of ${row.invoiceId} do not foot (total ${row.total}, paid ${row.paid}, balance ${row.balance})`,
      );
    const paidShown = original - remaining;
    const excess = paid - paidShown;

    const key = sectionOf(row, grouping, opts, intervalDays);
    const section = byKey.get(key) ?? { rows: [], original: 0, paid: 0, remaining: 0 };
    byKey.set(key, section);
    section.rows.push({ ...row, paidShown: fromCents(paidShown), overpaid: fromCents(excess) });
    section.original += original;
    section.paid += paidShown;
    section.remaining += remaining;
    overpaidCents += excess;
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
  return {
    grouping,
    sections,
    totalDue: fromCents(dueCents),
    overdue: fromCents(overdueCents),
    overpaid: fromCents(overpaidCents),
  };
}

/**
 * The lines of an activity statement, each a dated event with a positive amount; the sign is the kind's:
 * an invoice, a returned payment, a write-off taken back and an overpayment add; a payment, a credit applied, a write-off and a shortfall marked paid subtract.
 */
export const STATEMENT_LEDGER_KINDS = [
  "invoice",
  "payment",
  "credit",
  "returned_payment",
  "written_off",
  "write_off_taken_back",
  "marked_paid",
  "overpaid",
] as const;
export type StatementLedgerKind = (typeof STATEMENT_LEDGER_KINDS)[number];

const LEDGER_SIGN = {
  invoice: 1,
  payment: -1,
  credit: -1,
  returned_payment: 1,
  written_off: -1,
  write_off_taken_back: 1,
  marked_paid: -1,
  overpaid: 1,
} as const satisfies Record<StatementLedgerKind, 1 | -1>;

export interface StatementLedgerEvent {
  kind: StatementLedgerKind;
  /** The event's amount, never negative: the kind gives the sign. An invoice carries TODAY's total (W-1475 A4). */
  amount: number;
  /** The tenant day it lands on the account, "YYYY-MM-DD" (a payment or credit: {@link statementEventDay}). */
  day: string;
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
  adjustments: {
    returnedPayments: number;
    writtenOff: number;
    /** never netted into `writtenOff`: a month with only a take-back would go below zero */
    writeOffsTakenBack: number;
    overpaid: number;
  };
  closing: number;
  lines: StatementLedgerLine<E>[];
}

/**
 * Why a ledger was refused. Either one is a bug in the code that built the events, never a customer's state; the API
 * maps each to its own code (`STATEMENT_LEDGER_MISMATCH`, `STATEMENT_LEDGER_NEGATIVE_OPENING`).
 * - `mismatch`: the restated opening plus the period's lines is not the closing balance read for the period's end.
 * - `negative_opening`: the events before the period net below zero, which the statement basis never does.
 */
export type StatementLedgerFailure = "mismatch" | "negative_opening";

/** A refused ledger: the reason, and the figures that disagree. Never printed as a plug line. */
export class StatementLedgerError extends Error {
  constructor(
    readonly reason: StatementLedgerFailure,
    /** the closing passed in (`mismatch`), or 0, the least an opening may be (`negative_opening`) */
    readonly expected: number,
    readonly computed: number,
  ) {
    super(
      reason === "mismatch"
        ? `statementLedger: the opening plus the lines is ${computed}, not the closing balance ${expected}`
        : `statementLedger: the events before the period net to ${computed}, below zero`,
    );
    this.name = "StatementLedgerError";
  }
}

/**
 * The day a payment or credit lands on a statement (W-1475 B7): the day it was taken, or the invoice's issue day when
 * it was taken before (a deposit), so a deposit never sits alone in an earlier period's opening.
 */
export function statementEventDay(takenDay: string, issueDay: string): string {
  isoDay(takenDay, "takenDay");
  isoDay(issueDay, "issueDay");
  return takenDay > issueDay ? takenDay : issueDay;
}

function isoDay(value: string, name: string): string {
  if (typeof value !== "string" || !ISO_DAY.test(value))
    throw new RangeError(`statement: ${name} is not a YYYY-MM-DD day (${String(value)})`);
  return value;
}

/**
 * Builds an activity statement's ledger from ONE dated source: every event of the invoices the statement basis holds
 * today (a voided invoice, or one back in an open order, is not in it at all: W-1475 A2), each invoice at today's
 * total (A4). The opening is the events before `fromDay`; the lines are the events from `fromDay` to `toDay` in day
 * order (on a tie, charges before credits, else the caller's order), with a running balance; later events are not on this statement. Because the
 * opening and the lines come from the same source, a void, a void and reissue, a reopen that edits the total, or a
 * drop back to an open order all foot: a past statement shows today's figures, as A4 accepts.
 *
 * `closing` is the balance read independently for the period's end (the reader); it must equal opening + Σ lines to
 * the cent, else a coded `StatementLedgerError` ("mismatch"). An opening below zero is refused ("negative_opening").
 */
export function statementLedger<E extends StatementLedgerEvent>(input: {
  fromDay: string;
  toDay: string;
  closing: number;
  events: readonly E[];
}): StatementLedger<E> {
  const fromDay = isoDay(input.fromDay, "fromDay");
  const toDay = isoDay(input.toDay, "toDay");
  if (fromDay > toDay)
    throw new RangeError(`statementLedger: fromDay ${fromDay} is after toDay ${toDay}`);

  const byKind = Object.fromEntries(STATEMENT_LEDGER_KINDS.map((k) => [k, 0])) as Record<
    StatementLedgerKind,
    number
  >;
  let opening = 0;
  const inPeriod: { event: E; cents: number }[] = [];
  for (const event of input.events) {
    if (!(STATEMENT_LEDGER_KINDS as readonly string[]).includes(event.kind))
      throw new Error(`statementLedger: unknown line kind ${String(event.kind)}`);
    const cents = toCents(event.amount); // refuses a negative or non-number amount
    const day = isoDay(event.day, "event day");
    if (day < fromDay) opening += LEDGER_SIGN[event.kind] * cents;
    else if (day <= toDay) inPeriod.push({ event, cents });
  }
  if (opening < 0) throw new StatementLedgerError("negative_opening", 0, fromCents(opening));

  // stable; on a tie a charge prints before a credit (R-613: a same-day deposit never runs the balance below zero)
  inPeriod.sort((a, b) =>
    a.event.day !== b.event.day
      ? a.event.day < b.event.day
        ? -1
        : 1
      : LEDGER_SIGN[b.event.kind] - LEDGER_SIGN[a.event.kind],
  );
  let running = opening;
  const lines = inPeriod.map(({ event, cents }) => {
    byKind[event.kind] += cents;
    const signed = LEDGER_SIGN[event.kind] * cents;
    running += signed;
    return { ...event, signed: fromCents(signed), balance: fromCents(running) };
  });

  const closing = input.closing;
  if (
    typeof closing !== "number" ||
    !Number.isFinite(closing) ||
    closing < 0 ||
    toCents(closing) !== running
  )
    throw new StatementLedgerError("mismatch", closing, fromCents(running));
  return {
    opening: fromCents(opening),
    charges: fromCents(byKind.invoice),
    payments: fromCents(byKind.payment),
    credits: fromCents(byKind.credit),
    adjustments: {
      returnedPayments: fromCents(byKind.returned_payment),
      writtenOff: fromCents(byKind.written_off + byKind.marked_paid),
      writeOffsTakenBack: fromCents(byKind.write_off_taken_back),
      overpaid: fromCents(byKind.overpaid),
    },
    closing: fromCents(running),
    lines,
  };
}
