/**
 * W-1491 (owner Q2 (a)): the payment review workspace's categories. `PaymentReviewDismissal.category` stores one of these
 * strings (a String column, not a Prisma enum, so a new category is a code line here and never a migration sitting).
 * Every writer of a dismissal must pass its category through `isPaymentReviewCategory`; the pin spec keeps the list.
 * The API cannot load `@routeflow/types` at runtime (no-runtime-types-import.spec.ts), so this list is a local copy of
 * `packages/types/api/payment-review.ts`, pinned set-equal to it in payment-review-reader.spec.ts.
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
