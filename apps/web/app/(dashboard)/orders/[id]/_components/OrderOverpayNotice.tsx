"use client";

import * as React from "react";
import Link from "next/link";
import { Button } from "@routeflow/ui/web";
import { useHasAddon } from "@/lib/api/tobacco";
import { ORDERS_INLINE_RETURNS_ADDON } from "@/lib/api/addons";
import {
  orderOverpayCopy,
  parseOrderEditWouldOverpay,
  type OrderOverpayInfo,
} from "@/lib/order-overpay";
import {
  orderBelowCreditCopy,
  orderBelowCreditHref,
  parseOrderEditBelowCredit,
  type OrderBelowCreditInfo,
} from "@/lib/order-below-credit";
import { RecordInlineReturnDialog } from "../../../returns/_components/RecordInlineReturnDialog";

/**
 * P-4: a refused edit (`409 ORDER_EDIT_WOULD_OVERPAY`) shows FIXED copy and a "Record a return" button that opens the
 * order's existing inline-return dialog (web has no separate new-return route). Extracted so orders/[id]/page.tsx (pinned by
 * size-ratchet.spec.ts) adds only a hook call, a capture line and a render.
 * B1595: the sibling refusal `409 ORDER_EDIT_BELOW_CREDIT` (a cut below what a credit note or return already took) is
 * captured here too: fixed copy naming the line and the lowest it can go, and a link that opens the credit note.
 */
export function useOrderOverpayGuard(
  order: { id: string; customerId: string; customer?: { businessName?: string } } | undefined,
  editing = true,
) {
  const [info, setInfo] = React.useState<OrderOverpayInfo | null>(null);
  const [credit, setCredit] = React.useState<OrderBelowCreditInfo | null>(null);
  const [returnOpen, setReturnOpen] = React.useState(false);
  const hasInlineReturns = useHasAddon(ORDERS_INLINE_RETURNS_ADDON);
  const noticeRef = React.useRef<HTMLDivElement>(null);

  // Row 313: the notice sits by the line items, far above Save on a long order, so a refusal looked like nothing
  // happened. Each new refusal brings it into view and takes focus (role="alert" alone does not move the eye).
  React.useEffect(() => {
    if (!info && !credit) return;
    noticeRef.current?.scrollIntoView?.({ block: "center", behavior: "smooth" });
    noticeRef.current?.focus({ preventScroll: true });
  }, [info, credit]);

  // The notice belongs to edit mode: leaving it (Cancel, a successful save, a status change) must not leave a
  // stale "this edit would overpay" notice, or its open return dialog, on the read-only page.
  React.useEffect(() => {
    if (editing) return;
    setInfo(null);
    setCredit(null);
    setReturnOpen(false);
  }, [editing]);

  // The notice renders only in edit mode, so only an edit-mode 409 is ours; anywhere else it falls through
  // to the global toast (mutation-error-toast.ts no longer swallows the code).
  const capture = (err: unknown): boolean => {
    const parsed = editing ? parseOrderEditWouldOverpay(err) : null;
    const below = editing && !parsed ? parseOrderEditBelowCredit(err) : null;
    if (parsed || below) {
      setInfo(parsed); // one notice at a time: the newest refusal
      setCredit(below);
    }
    return parsed !== null || below !== null;
  };
  /** `meta.localErrorToast` predicate for the edit-save mutation: skip the global toast when the notice shows. */
  const ownsToast = (err: unknown): boolean =>
    editing &&
    (parseOrderEditWouldOverpay(err) !== null || parseOrderEditBelowCredit(err) !== null);
  const creditHref = credit ? orderBelowCreditHref(credit) : null;

  const node = info ? (
    <div
      ref={noticeRef}
      role="alert"
      tabIndex={-1}
      data-testid="order-overpay-notice"
      className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-navy focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400"
    >
      <p>{orderOverpayCopy(info, hasInlineReturns)}</p>
      <div className="mt-2 flex gap-2">
        {hasInlineReturns && (
          <Button
            variant="secondary"
            size="sm"
            className="h-11"
            onClick={() => setReturnOpen(true)}
          >
            Record a return
          </Button>
        )}
        <Button variant="ghost" size="sm" className="h-11" onClick={() => setInfo(null)}>
          Dismiss
        </Button>
      </div>
      <RecordInlineReturnDialog
        open={returnOpen}
        onClose={() => setReturnOpen(false)}
        customerId={order?.customerId ?? ""}
        customerName={order?.customer?.businessName}
        orderId={order?.id}
        allowRefund
      />
    </div>
  ) : credit ? (
    <div
      ref={noticeRef}
      role="alert"
      tabIndex={-1}
      data-testid="order-below-credit-notice"
      className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-navy focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400"
    >
      <p>{orderBelowCreditCopy(credit)}</p>
      <div className="mt-2 flex gap-2">
        {creditHref && (
          <Link
            href={creditHref}
            className="inline-flex h-11 items-center rounded-md border border-gray-300 bg-white px-3 font-medium"
          >
            {credit.creditNoteId ? "Open the credit note" : "Open the invoice"}
          </Link>
        )}
        <Button variant="ghost" size="sm" className="h-11" onClick={() => setCredit(null)}>
          Dismiss
        </Button>
      </div>
    </div>
  ) : null;

  return { capture, ownsToast, node };
}
