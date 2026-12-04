import Link from "next/link";
import { Badge } from "@routeflow/ui/web";
import type { OrderInvoicesNeedReview } from "@routeflow/types";
import { OUT_OF_STEP_BADGE_COPY, outOfStepOf, type OutOfStepInvoice } from "./invoice-out-of-step";

/**
 * B1116: office-only "Invoices need review" badge for the staff order header. The server sends the
 * field to staff only (never on a buyer, customer or driver read) and `flagged` is the live derived
 * truth, so the badge clears itself once the invoices are fixed. Renders nothing otherwise.
 * The tooltip explains why, and — when a driver's stop completion left the audit row — who and when.
 */
const FALLBACK_REASON = "This order's invoices need review before more is billed on it.";

/** B1659 PR-C2: the order's one live DRAFT, the only invoice "Update from order" can bring in step; else null. */
export function singleDraftId(invoices?: Array<{ id: string; status: string }>): string | null {
  const drafts = (invoices ?? []).filter((i) => i.status === "DRAFT");
  return drafts.length === 1 ? drafts[0].id : null;
}

export function InvoicesNeedReviewBadge({
  review,
  draftInvoiceId,
  invoices,
}: {
  review?: OrderInvoicesNeedReview | null;
  /** B1659 PR-C2 (C2-13, S-24): the badge's action, a link that opens the sheet on that draft. */
  draftInvoiceId?: string | null;
  /** B1659 PR-C2b: the order's invoices; a SENT or paid one (no live draft) swaps in its own fixed words. */
  invoices?: ReadonlyArray<OutOfStepInvoice>;
}) {
  if (!review?.flagged) return null;
  const outOfStep = outOfStepOf(invoices);
  const lines = [
    outOfStep ? OUT_OF_STEP_BADGE_COPY[outOfStep.kind] : (review.reason ?? FALLBACK_REASON),
  ];
  if (review.flaggedAtStop) {
    const when = new Date(review.flaggedAtStop.at);
    const at = Number.isNaN(when.getTime())
      ? ""
      : ` on ${when.toLocaleString("en-US", {
          month: "short",
          day: "numeric",
          hour: "numeric",
          minute: "2-digit",
        })}`;
    lines.push(`Flagged at stop completion by ${review.flaggedAtStop.by}${at}`);
  }
  const badge = (
    <Badge
      variant="warning"
      label="Invoices need review"
      title={lines.join("\n")}
      data-testid="order-invoices-need-review-badge"
    />
  );
  if (!draftInvoiceId) return badge;
  return (
    <span className="inline-flex items-center gap-2">
      {badge}
      <Link
        href={`/invoices/${draftInvoiceId}?update=from-order`}
        className="inline-flex min-h-11 items-center text-sm font-medium text-navy underline"
      >
        Update from order
      </Link>
    </span>
  );
}
