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
}
