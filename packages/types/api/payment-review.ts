/**
 * W-1491 (owner Q2 (a)): the payment review workspace, one shape for the API reader and the web page
 * (GET /payment-review). `PaymentReviewDismissal.category` stores one of these strings (a String column, not a Prisma
 * enum, so a new category is a code line here and never a migration sitting). Every writer of a dismissal must pass its
 * category through `isPaymentReviewCategory`; the pin spec keeps the list.
 */
export const PAYMENT_REVIEW_CATEGORIES = [
  "UNAPPLIED",
  "OVERPAID",
  "POSSIBLE_DUPLICATE",
  "STALE_DRAFT",
  "UNCLEARED_CHEQUE",
  "DISPUTED",
] as const;

export type PaymentReviewCategory = (typeof PAYMENT_REVIEW_CATEGORIES)[number];

export function isPaymentReviewCategory(value: unknown): value is PaymentReviewCategory {
  return (
    typeof value === "string" && (PAYMENT_REVIEW_CATEGORIES as readonly string[]).includes(value)
  );
}

export interface PaymentReviewRow {
  category: PaymentReviewCategory;
  kind: "PAYMENT" | "ADVANCE";
  id: string;
  customerId: string;
  customerName: string;
  /** What the customer owes: the sum of their OWED invoices' balances (never delivered drafts), 0 when nothing. */
  customerOwes: number;
  invoiceId: string | null;
  invoiceNumber: string | null;
  /** Money, rounded to cents: the payment or the advance's open balance. */
  amount: number;
  method: string | null;
  reference: string | null;
  /** The date staff read it by: paid date or advance received date (ISO time). */
  date: string;
  /** The invoice's owing balance (0 when it owes nothing). Null for an advance. */
  invoiceBalance: number | null;
  reason: string | null;
  /** POSSIBLE_DUPLICATE only: rows with the same key are one repeated payment (customer, method, ref, amount, paid day). */
  groupKey?: string;
}

export interface PaymentReviewPage {
  category: PaymentReviewCategory;
  rows: PaymentReviewRow[];
  hasMore: boolean;
}

/** Narrow a page to one customer, and/or to rows "From an import" (never claims to show all imported money). */
export interface PaymentReviewFilters {
  customerId?: string;
  imported?: boolean;
  /** W-1491 P2: true = only rows staff marked "Checked, keep it" (default: those rows are hidden). */
  checked?: boolean;
}

/** W-1491 P2: one row a mark covers. A duplicate group's rows all carry the `groupKey` the reader gave them. */
export interface PaymentReviewTarget {
  kind: "PAYMENT" | "ADVANCE";
  id: string;
  groupKey?: string;
}

/** POST /payment-review/keep and /restore (Keep / Bring back). Money is never changed by either. */
export interface PaymentReviewMarkRequest {
  category: PaymentReviewCategory;
  targets: PaymentReviewTarget[];
}
export interface PaymentReviewKeepResult {
  kept: number;
  /** Targets that were already kept (a second Keep is not an error). */
  already: number;
}
export interface PaymentReviewRestoreResult {
  restored: number;
}

/** POST /payment-review/flag (a note is required) and /clear-flag. A flag only: the payment still counts everywhere. */
export interface PaymentReviewFlagRequest {
  paymentId: string;
  reason?: string;
}
export interface PaymentReviewFlagResult {
  changed: boolean;
}

// ─── W-1491 P3: use unused advances on invoices (D9, D10) ─────────────────────────────────────────────

/** Rows per apply, and advances per preview: a named constant, never a literal at a call site. */
export const MAX_MATCH_ROWS = 100;

/** Why an invoice was left out of a preview. */
export type MatchLeftOutReason = "UNCONFIRMED" | "IN_DISPUTE";

/** One advance placed on one invoice. The apply sends all four fields back; `seenBalance` is the balance before it. */
export interface MatchRow {
  advanceId: string;
  invoiceId: string;
  invoiceNumber: string;
  amount: number;
  seenBalance: number;
}

export interface MatchCustomerPreview {
  customerId: string;
  customerName: string;
  rows: MatchRow[];
  leftOut: { invoiceId: string; invoiceNumber: string; reason: MatchLeftOutReason }[];
  /** Invoice numbers of this customer's unsent or draft invoices: the advance may be a deposit for one. */
  maybeDepositFor: string[];
  /** False when `maybeDepositFor` is not empty. Never ticked across customers. */
  selected: boolean;
}

export interface MatchPreview {
  customers: MatchCustomerPreview[];
  /** Advances asked for that are not offered (unknown, empty, not confirmed money, or their customer owes nothing). */
  skipped: { advanceId: string; code: string }[];
}

export type MatchOutcome = "APPLIED" | "CHANGED" | "NOT_APPLIED";

export interface MatchRowResult {
  advanceId: string;
  invoiceId: string;
  outcome: MatchOutcome;
  /** The server's applied amount when APPLIED, else the coded refusal. */
  appliedAmount?: number;
  code?: string;
  message?: string;
}

export interface MatchApplyResult {
  results: MatchRowResult[];
}
