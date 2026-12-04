import Link from "next/link";
import { Button } from "@routeflow/ui/web";
import type { OrderInvoicesNeedReview, ToCollectState } from "@routeflow/types";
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

type FlagLine = {
  id?: string;
  status?: string;
  name?: string | null;
  product?: Parameters<typeof orderLineName>[0]["product"];
  deliveredQty?: number | string | null;
  invoicedQty?: number | string | null;
};

const FALLBACK_REASON = "This order's invoices need review before more is billed on it.";
/** The server's words for a delivered quantity that is not fully on an invoice yet, for a web copy too stale to count. */
const LINE_SHORT_FALLBACK = "Part of what was delivered on this order isn't on an invoice yet.";
const SHORT_EPSILON = 0.001;
const MAX_NAMES = 3;

/**
 * lens-0815: what the order's own lines say is delivered but not (fully) invoiced, as one plain sentence. The numbers are
 * quantities only (never money), written with the formatter the line cards use. Null when this copy of the order shows
 * no short line (a stale read), so the caller shows the server's sentence.
 */
export function lineShortSentence(lines?: ReadonlyArray<FlagLine> | null): string | null {
  const short = (lines ?? [])
    .filter((l) => l.status !== "CANCELLED")
    .map((l) => ({
      name: orderLineName(l) ?? "item",
      delivered: Number(l.deliveredQty ?? 0),
      billed: Number(l.invoicedQty ?? 0),
    }))
    .filter((l) => l.delivered - l.billed > SHORT_EPSILON);
  if (short.length === 0) return null;
  if (short.length === 1) {
    const [l] = short;
    return `${formatQty(l.billed)} of ${formatQty(l.delivered)} ${l.name} delivered are on an invoice.`;
  }
  const named = short
    .slice(0, MAX_NAMES)
    .map((l) => `${l.name} (${formatQty(l.billed)} of ${formatQty(l.delivered)})`);
  const more = short.length - named.length;
  const list = more > 0 ? `${named.join(", ")}, and ${more} more` : named.join(", ");
  return `Some delivered items aren't fully on an invoice: ${list}.`;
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
    invoicesNeedReview?: OrderInvoicesNeedReview;
    toCollect?: ToCollectState;
    invoices?: Array<{
      id: string;
      status: string;
      invoiceNumber?: string;
      payments?: ReadonlyArray<unknown>;
    }>;
    lineItems?: ReadonlyArray<FlagLine>;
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
