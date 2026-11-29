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
  customer: { id: string; businessName: string };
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
  credits: AccountStatementCredit[];
}

/** `POST /customers/:id/account-statement/email` body. Omit `email` to use the address on file. */
export interface SendAccountStatementEmailRequest {
  email?: string;
}

/** What the email route answers. `warning` is set when the tenant's own SMTP failed and the platform's carried the send. */
export interface SendAccountStatementEmailResult {
  success: true;
  sentTo: string;
  warning?: string;
  fromAddress?: string;
}
