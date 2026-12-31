// ─── Customer account statement: the DTO (web, mobile, PDF and API) ─────────────────────────────────────────────────
//
// SA-1078 (W-1096). One read answers "what does this customer owe us, on which invoices, what was paid and what was
// not". Every figure is the server's, in dollars rounded to the cent; the screens never add, net or clamp. The API
// imports this type-only (L-261), and the numbers come from `statementOutstandingAmount`, so `openBalance` is the sum of
// the `unpaid` column and equals the figure the customer page shows.
//
// Routes: `GET /customers/:id/account-statement` (staff) and `GET /buyer/account-statement` (the buyer's own view,
// which omits `emailOnFile` and every `toCollect`).

import type { ToCollectState } from "./enums";

/** W-1467: the staff statement's "due soon" figure (server-derived; clients never sum it). */
export interface StatementDueSoon {
  /** open, issued invoices that still owe, are not overdue, and fall due from the tenant's today through today + windowDays */
  count: number;
  /** Σ their balance due, rounded to the cent */
  balance: number;
  /** the earliest of their due days, "YYYY-MM-DD" (a calendar day: format it with a calendar-date formatter); null when count is 0 */
  nextDueDate: string | null;
  windowDays: number;
}

/** One invoice that still owes. Oldest first. Overpaid, exactly-paid, void and written-off invoices are not rows; a draft is a row only on a delivered or refused order. */
export interface AccountStatementInvoice {
  id: string;
  invoiceNumber: string;
  issueDate: string;
  dueDate: string | null;
  total: number;
  /** confirmed money applied to this invoice (a DRAFT or VOID payment is not money) */
  paid: number;
  /** credit notes, returns and advances applied to this invoice */
  credit: number;
  /** total − paid − credit, clamped at 0 and rounded to the cent */
  unpaid: number;
  /** whole days past the due date in the tenant's zone; 0 when due today, not yet due, no due date, or a not-sent DRAFT (SA-1164 22:42Z D3e) */
  daysLate: number;
  /**
   * true only on a delivered, unsent DRAFT invoice (SA-1164 22:05Z): the row counts toward the open balance but the customer
   * cannot open it yet. Absent on every issued invoice. The buyer screens say "Not sent yet" and show no open link.
   */
  notSentYet?: boolean;
  /** staff route only */
  toCollect?: ToCollectState;
}

/** One confirmed payment or credit in the last 30 days, on any invoice (a paid invoice still shows its payment). */
export interface AccountStatementPayment {
  /** the tenant-zone day it was collected, "YYYY-MM-DD"; print it with a calendar-date formatter, never a zone */
  date: string;
  kind: "PAYMENT" | "CREDIT";
  method: string;
  reference: string | null;
  invoiceNumber: string;
  amount: number;
}

/** An unused credit note or an advance with a balance. Omitted when there are none. */
export interface AccountStatementCredit {
  kind: "CREDIT_NOTE" | "ADVANCE";
  id: string;
  number: string | null;
  /** Buyer route only: an advance row's whole name, "Credit from payment" (no reference, never "Advance"). */
  label?: string;
  /** the tenant-zone day it was issued or received, "YYYY-MM-DD" */
  date: string;
  /** a credit note's reason only; always null for an advance (its notes are staff-only) */
  reason: string | null;
  /** what is left to use */
  remaining: number;
  expiresAt: string | null;
}

export interface AccountStatement {
  /** the tenant-zone day the figures are read at */
  asOf: string;
  /** `customerNumber`: absent when the customer has none, and on the portal's own page (W-3827) */
  customer: { id: string; businessName: string; customerNumber?: string };
  /** staff route only */
  emailOnFile?: string | null;
  /** sum of `openInvoices[].unpaid`; never nets credit */
  openBalance: number;
  /** the part of `openBalance` past its due date; never above `openBalance` */
  overdue: number;
  /** unused credit notes plus advances with a balance */
  creditAvailable: number;
  /** `openBalance` less `creditAvailable`, not below 0 */
  afterCredit: number;
  /** post-dated checks held, not counted as paid yet */
  waitingToClear: number;
  openInvoices: AccountStatementInvoice[];
  recentPayments: AccountStatementPayment[];
  /** true when more than 50 payments fell in the last 30 days and the list was cut */
  recentPaymentsTruncated: boolean;
  /** PR5: refunds paid in the same window, newest first; empty when none */
  recentRefunds?: AccountStatementRefund[];
  credits: AccountStatementCredit[];
  /** W-1475: the grouped view, present only when the request carried a statement option (`StatementOptions`) */
  statement?: StatementViewDto;
}

/** `POST /customers/:id/account-statement/email` body. Omit `email` to use the address on file; the statement options pick the kind and period or day. */
export interface SendAccountStatementEmailRequest extends StatementOptions {
  email?: string;
}

/** What the email route answers. `warning` is set when the tenant's own SMTP failed and the platform's carried the send. */
export interface SendAccountStatementEmailResult {
  success: true;
  sentTo: string;
  warning?: string;
  fromAddress?: string;
  /** W-1493: set ONLY when the email went out but writing it to the contact log failed. */
  contactLogFailed?: true;
}

// ─── W-1475 (row 09): statement options, groupings and sections ─────────────────────────────────────────────────────
//
// One options object drives the statement view, its PDF and its email (web, mobile, buyer twins). Days are the
// tenant's calendar days, "YYYY-MM-DD"; the server turns them into instants once (`resolveStatementWindow`) and
// refuses a day after the tenant's today, `from` after `to`, a period over 13 months (`STATEMENT_RANGE_MAX_MONTHS`
// in `@routeflow/pricing`), and options of the other kind, each a 400 with a code from `API_ERROR_CODES`
// (`STATEMENT_DATE_AFTER_TODAY`, `STATEMENT_RANGE_INVERTED`, `STATEMENT_RANGE_TOO_LONG`, `STATEMENT_OPTION_MISMATCH`).
// The value lists below are pinned equal to pricing's `STATEMENT_KINDS`, `STATEMENT_GROUPINGS` and
// `STATEMENT_SECTION_KEYS` by `packages/pricing/src/statement.spec.ts`.

/**
 * - `OPEN`: what the customer owes as of a day (default today); outstanding invoices only.
 * - `ACTIVITY`: a period `from`-`to` (default this month): opening balance, the period's invoices, payments, credits
 *   and named adjustments, closing balance.
 */
export const STATEMENT_KIND_VALUES = ["OPEN", "ACTIVITY"] as const;
export type StatementKind = (typeof STATEMENT_KIND_VALUES)[number];

/**
 * How a business groups the invoices on its statements (owner 11-29), policy `invoicing.statementGrouping`:
 * - `status`: Unpaid, Partly paid, Paid (an activity statement adds "Open from before" the period);
 * - `aging`: the aging buckets by days late, "Not sent yet" for delivered drafts (never a bucket), and Paid.
 */
export const STATEMENT_GROUPING_VALUES = ["status", "aging"] as const;
export type StatementGrouping = (typeof STATEMENT_GROUPING_VALUES)[number];

/**
 * Every section key, in print order within a grouping: status `unpaid`, `partly_paid`, `not_sent`, `paid`, `open_before`; aging
 * `current`, `b1`..`b4` (`AGING_BUCKET_VALUES`), `not_sent`, `paid`. An empty section is never sent.
 */
export const STATEMENT_SECTION_KEY_VALUES = [
  "unpaid",
  "partly_paid",
  "not_sent",
  "paid",
  "open_before",
  "current",
  "b1",
  "b2",
  "b3",
  "b4",
] as const;
export type StatementSectionKey = (typeof STATEMENT_SECTION_KEY_VALUES)[number];

/** The statement request's options (query string on the GETs, body fields on the email POST). All optional. */
export interface StatementOptions {
  /** default `OPEN` */
  kind?: StatementKind;
  /** `OPEN` only: the day the figures are read at, at its end (default the tenant's today) */
  asOf?: string;
  /** `ACTIVITY` only: the period's first day (default the first of `to`'s month) */
  from?: string;
  /** `ACTIVITY` only: the period's last day, inclusive (default the tenant's today) */
  to?: string;
}

/** A section's bold totals, server-summed in cents; clients never add rows up. */
export interface StatementSectionTotals {
  /** Σ invoice totals */
  original: number;
  /** Σ paid and credited at the statement's moment, each row at most its total (an overpayment shows as credit) */
  paid: number;
  /** Σ remaining balances (each clamped at 0) */
  remaining: number;
}

/** One section of a statement: its rows in the server's order, and their totals. */
export interface StatementSectionDto<Row> {
  key: StatementSectionKey;
  rows: Row[];
  totals: StatementSectionTotals;
}

/** One invoice row of a grouped statement, in dollars; `paidShown` is what the Paid column prints. */
export interface StatementViewRowDto {
  invoiceId: string;
  invoiceNumber: string;
  dueDay: string | null;
  total: number;
  paidShown: number;
  balance: number;
}

/** `GET /customers/:id/account-statement` with options: the sections and, for `ACTIVITY`, the period's ledger. All figures server-summed. */
export interface StatementViewDto {
  kind: StatementKind;
  /** `OPEN` */
  asOf?: string;
  /** `ACTIVITY`, inclusive days */
  from?: string;
  to?: string;
  grouping: StatementGrouping;
  sections: StatementSectionDto<StatementViewRowDto>[];
  totalDue: number;
  overdue: number;
  /** Σ overpayments, shown as credit and never taken off `totalDue` */
  overpaid: number;
  /** `ACTIVITY` only; `opening` + `charges` - `payments` - `credits` + `adjustments.returnedPayments` - `adjustments.writtenOff` + `adjustments.writeOffsTakenBack` + `adjustments.overpaid` = `closing` */
  ledger?: {
    opening: number;
    closing: number;
    charges: number;
    payments: number;
    credits: number;
    adjustments: {
      returnedPayments: number;
      writtenOff: number;
      writeOffsTakenBack: number;
      overpaid: number;
    };
  };
}

/** PR5 (owner Q4): one PAID refund in the last 30 days, one line each. No staff name: the customer sees this read too. */
export interface AccountStatementRefund {
  /** the tenant-zone day it was paid, "YYYY-MM-DD" */
  date: string;
  amount: number;
  tender: string | null;
  reference: string | null;
}
