import Link from "next/link";
import { Badge } from "@routeflow/ui/web";
import type { OrderInvoicesNeedReview } from "@routeflow/types";
import { invoiceUpdateFromOrderHref } from "@/lib/invoice-update-link";
import { OUT_OF_STEP_BADGE_COPY, outOfStepOf, type OutOfStepInvoice } from "./invoice-out-of-step";

/**
 * B1116: office-only "Invoices need review" badge for the staff order header. The server sends the
 * field to staff only (never on a buyer, customer or driver read) and `flagged` is the live derived
 * truth, so the badge clears itself once the invoices are fixed. Renders nothing otherwise.
 * The tooltip explains why, and — when a driver's stop completion left the audit row — who and when.
 */
const FALLBACK_REASON = "This order's invoices need review before more is billed on it.";

/**
 * B1659 PR-C2 (R-1544 note 2): the live DRAFT that "Update from order" opens, else null. With several drafts it is the newest:
 * the highest invoice number by number (INV-2026-10 after INV-2026-9), the last listed when numbers are missing or tie.
 */
export function newestDraftId(
  invoices?: ReadonlyArray<{ id: string; status: string; invoiceNumber?: string }> | null,
): string | null {
  const drafts = (invoices ?? []).filter((i) => i.status === "DRAFT");
  let newest = drafts[0];
  for (const d of drafts.slice(1)) {
    const later =
      !d.invoiceNumber ||
      !newest.invoiceNumber ||
      d.invoiceNumber.localeCompare(newest.invoiceNumber, undefined, { numeric: true }) >= 0;
    if (later) newest = d;
  }
  return newest?.id ?? null;
}

/** "Flagged at stop completion by {who} on {when}", from the audit row; null when the flag was not raised at a stop. */
export function flaggedAtStopLine(review?: OrderInvoicesNeedReview | null): string | null {
  if (!review?.flaggedAtStop) return null;
  const when = new Date(review.flaggedAtStop.at);
  const at = Number.isNaN(when.getTime())
    ? ""
    : ` on ${when.toLocaleString("en-US", {
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
      })}`;
  return `Flagged at stop completion by ${review.flaggedAtStop.by}${at}`;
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
  const stopLine = flaggedAtStopLine(review);
  if (stopLine) lines.push(stopLine);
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
        href={invoiceUpdateFromOrderHref(draftInvoiceId)}
        className="inline-flex min-h-11 items-center text-sm font-medium text-navy underline"
      >
        Update from order
      </Link>
    </span>
  );
}
