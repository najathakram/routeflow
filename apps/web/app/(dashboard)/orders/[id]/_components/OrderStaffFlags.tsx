import Link from "next/link";
import { billableDeliveredQty, deliveredNotBilledQty } from "@routeflow/pricing";
import { Button } from "@routeflow/ui/web";
import type { LineEditModeFields, OrderInvoicesNeedReview, ToCollectState } from "@routeflow/types";
import { ToCollectChip } from "@/components/ToCollectChip";
import { formatQty } from "@/lib/format";
import { invoiceUpdateFromOrderHref } from "@/lib/invoice-update-link";
import { orderLineName } from "@/lib/product-display";
import {
  flaggedAtStopLine,
  InvoicesNeedReviewBadge,
  newestDraftId,
} from "./InvoicesNeedReviewBadge";
import { OUT_OF_STEP_BADGE_COPY, outOfStepOf } from "./invoice-out-of-step";
import { StampedLineAnswers } from "./StampedLineAnswers";

export type FlagLine = {
  id?: string;
  status?: string;
  name?: string | null;
  product?: Parameters<typeof orderLineName>[0]["product"];
  qty?: number | string | null;
  deliveredQty?: number | string | null;
  invoicedQty?: number | string | null;
};

const FALLBACK_REASON = "This order's invoices need review before more is billed on it.";
/** The server's words for a delivered quantity that is not fully on an invoice yet, for a web copy too stale to count. */
const LINE_SHORT_FALLBACK = "Part of what was delivered on this order isn't on an invoice yet.";
const SHORT_EPSILON = 0.001;
const MAX_NAMES = 3;

const liveLines = (lines?: ReadonlyArray<FlagLine> | null) =>
  (lines ?? [])
    .filter((l) => l.status !== "CANCELLED")
    .map((l) => ({
      name: orderLineName(l) ?? "item",
      qty: Number(l.qty ?? 0),
      handedOver: Number(l.deliveredQty ?? 0),
      delivered: billableDeliveredQty(l.qty, l.deliveredQty),
      billed: Number(l.invoicedQty ?? 0),
    }));

/** At most MAX_NAMES entries, then "and N more". */
function nameList(entries: string[]): string {
  const named = entries.slice(0, MAX_NAMES);
  const more = entries.length - named.length;
  return more > 0 ? `${named.join(", ")}, and ${more} more` : named.join(", ");
}

/**
 * lens-0815: what the order's own lines say is delivered but not (fully) invoiced, as one plain sentence. The numbers are
 * quantities only (never money), written with the formatter the line cards use. Null when this copy of the order shows
 * no short line (a stale read), so the caller shows the server's sentence.
 */
export function lineShortSentence(lines?: ReadonlyArray<FlagLine> | null): string | null {
  const short = liveLines(lines).filter((l) => l.delivered - l.billed > SHORT_EPSILON);
  if (short.length === 0) return null;
  if (short.length === 1) {
    const [l] = short;
    return `${formatQty(l.billed)} of ${formatQty(l.delivered)} ${l.name} delivered are on an invoice.`;
  }
  const list = nameList(
    short.map((l) => `${l.name} (${formatQty(l.billed)} of ${formatQty(l.delivered)})`),
  );
  return `Some delivered items aren't fully on an invoice: ${list}.`;
}

/**
 * W-2142: handed over beyond the line's own qty (the line was cut after hand-over). It never blocks a send. The rule is the
 * pricing predicate's own (`deliveredNotBilledQty`: DELIVERED, line billed to its qty); the flag is off when this runs, so
 * the line's invoicedQty is what the invoices bill. Null when no line qualifies.
 */
export function notBilledSentence(
  status: string | undefined,
  lines?: ReadonlyArray<FlagLine> | null,
): string | null {
  const over = liveLines(lines)
    .map((l) => ({
      name: l.name,
      extra: deliveredNotBilledQty(status ?? "", l.qty, l.handedOver, l.billed),
    }))
    .filter((l) => l.extra > 0);
  if (over.length === 0) return null;
  return `${nameList(over.map((l) => `${formatQty(l.extra)} ${l.name}`))} handed over, not billed`;
}

/**
 * The staff order header's flags, in one slot: "Invoices need review" (B1116) and "To collect" (SA-1026, a check not
 * received yet). The server sends both fields to staff only and derives both; this renders them and re-derives nothing.
 * lens-0815: a flagged order also gets its sentence as visible text on its own row (the badge's hover title is not the only
 * place), with the one control that fixes it: update the newest open draft, else split (when this viewer may).
 */
export function OrderStaffFlags({
  order,
  onSplit,
}: {
  order: {
    id?: string;
    status?: string;
    invoicesNeedReview?: OrderInvoicesNeedReview;
    toCollect?: ToCollectState;
    invoices?: Array<{
      id: string;
      status: string;
      invoiceNumber?: string;
      payments?: ReadonlyArray<unknown>;
    }>;
    lineItems?: ReadonlyArray<FlagLine & Partial<LineEditModeFields>>;
  };
  /** Opens the page's split-invoice modal; absent where this viewer cannot split (a customer, or an edit in progress). */
  onSplit?: (open: boolean) => void;
}) {
  const review = order.invoicesNeedReview;
  const draftId = newestDraftId(order.invoices);
  const lineShort = review?.flagged === true && review.kind === "LINE_SHORT";
  const sentence = lineShort
    ? (lineShortSentence(order.lineItems) ?? review.reason ?? LINE_SHORT_FALLBACK)
    : (() => {
        const outOfStep = outOfStepOf(order.invoices);
        return outOfStep
          ? OUT_OF_STEP_BADGE_COPY[outOfStep.kind]
          : (review?.reason ?? FALLBACK_REASON);
      })();
  // Staff only (the server sends `invoicesNeedReview` to staff alone); a blocking flag already owns the row.
  const notBilled =
    review && !review.flagged ? notBilledSentence(order.status, order.lineItems) : null;
  const stopLine = lineShort ? null : flaggedAtStopLine(review);
  return (
    <>
      <InvoicesNeedReviewBadge
        review={review}
        // For LINE_SHORT the line below owns the one control; the badge adds no second link.
        draftInvoiceId={lineShort ? null : draftId}
        invoices={order.invoices}
      />
      <ToCollectChip state={order.toCollect} />
      {order.id && <StampedLineAnswers orderId={order.id} lines={order.lineItems} />}
      {notBilled && (
        <div
          role="status"
          data-testid="order-delivered-not-billed-line"
          className="basis-full text-sm text-navy"
        >
          {notBilled}
        </div>
      )}
      {review?.flagged && (
        <div
          role="status"
          data-testid="order-invoices-review-line"
          className="basis-full text-sm text-navy"
        >
          <span>{sentence}</span>
          {lineShort && draftId && (
            <>
              {" "}
              <span>Update the invoice from the order.</span>{" "}
              <Link
                href={invoiceUpdateFromOrderHref(draftId)}
                className="inline-flex min-h-11 items-center font-medium text-navy underline"
              >
                Update from order
              </Link>
            </>
          )}
          {lineShort && !draftId && onSplit && (
            <>
              {" "}
              <span>Bill the rest with Split into invoice.</span>{" "}
              <Button size="sm" variant="secondary" onClick={() => onSplit(true)}>
                Split into invoice…
              </Button>
            </>
          )}
          {stopLine && <span className="block text-xs text-navy/60">{stopLine}</span>}
        </div>
      )}
    </>
  );
}
