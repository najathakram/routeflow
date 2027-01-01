"use client";

import * as React from "react";
import Link from "next/link";
import { Button } from "@routeflow/ui/web";
import { useHasAddon } from "@/lib/api/tobacco";
import { ORDERS_INLINE_RETURNS_ADDON } from "@/lib/api/addons";
import {
  orderOverpayCopy,
  parseOrderEditBelowCredit,
  parseOrderEditEmptiesInvoice,
  parseOrderEditWouldOverpay,
  type OrderOverpayInfo,
} from "@/lib/order-overpay";
import { RecordInlineReturnDialog } from "../../../returns/_components/RecordInlineReturnDialog";
import { useOrderInvoiceSyncGuard } from "./OrderInvoiceSyncNotice";

/**
 * Row 313: the notice sits by the line items, far above Save on a long order, so a refusal looked like nothing
 * happened. Each new refusal brings it into view and takes focus (role="alert" alone does not move the eye).
 */
export function useNoticeInView(refusal: object | null) {
  const noticeRef = React.useRef<HTMLDivElement>(null);
  React.useEffect(() => {
    if (!refusal) return;
    noticeRef.current?.scrollIntoView?.({ block: "center", behavior: "smooth" });
    noticeRef.current?.focus({ preventScroll: true });
  }, [refusal]);
  return noticeRef;
}

/**
 * P-4: a refused edit (`409 ORDER_EDIT_WOULD_OVERPAY`) shows FIXED copy and a "Record a return" button that opens the
 * order's existing inline-return dialog (web has no separate new-return route). Extracted so orders/[id]/page.tsx (pinned by
 * size-ratchet.spec.ts) adds only a hook call, a capture line and a render.
 * B1595: `409 ORDER_EDIT_BELOW_CREDIT` shows in the same notice: the line, its floor, and a link to the credit note.
 */
export function useOrderOverpayGuard(
  order:
    | {
        id: string;
        customerId: string;
        customer?: { businessName?: string };
        invoices?: Array<{ id: string; status: string; invoiceNumber?: string }>;
      }
    | undefined,
  editing = true,
  /** B1659 PR-C2: the page's own save, re-run by "Update invoice and save" with `ack()` spread into its body. */
  resave?: () => void,
) {
  const sync = useOrderInvoiceSyncGuard(order, editing, resave);
  const [info, setInfo] = React.useState<OrderOverpayInfo | null>(null);
  const [credit, setCredit] = React.useState<ReturnType<typeof parseOrderEditBelowCredit>>(null);
  const [returnOpen, setReturnOpen] = React.useState(false);
  const hasInlineReturns = useHasAddon(ORDERS_INLINE_RETURNS_ADDON);
  const noticeRef = useNoticeInView(info ?? credit);

  // The notice belongs to edit mode: leaving it (Cancel, a successful save, a status change) must not leave a
  // stale "this edit would overpay" notice, or its open return dialog, on the read-only page.
  React.useEffect(() => {
    if (editing) return;
    setInfo(null);
    setCredit(null);
    setReturnOpen(false);
  }, [editing]);

  const linked = (err: unknown) =>
    parseOrderEditBelowCredit(err) ?? parseOrderEditEmptiesInvoice(err, order?.invoices);
  // The notice renders only in edit mode, so only an edit-mode 409 is ours; anywhere else it falls through
  // to the global toast (mutation-error-toast.ts no longer swallows the code).
  const capture = (err: unknown): boolean => {
    const parsed = editing ? parseOrderEditWouldOverpay(err) : null;
    const below = editing && !parsed ? linked(err) : null;
    if (parsed || below) {
      setInfo(parsed); // one notice at a time: the newest refusal
      setCredit(below);
      sync.dismissSheet(); // the open sheet must not hide this notice
    }
    return parsed !== null || below !== null || sync.capture(err);
  };
  /** `meta.localErrorToast` predicate for the edit-save mutation: skip the global toast when the notice shows. */
  const ownsToast = (err: unknown): boolean =>
    (editing && (parseOrderEditWouldOverpay(err) !== null || linked(err) !== null)) ||
    sync.ownsToast(err);

  const overpayNode =
    info || credit ? (
      <div
        ref={noticeRef}
        role="alert"
        tabIndex={-1}
        data-testid={info ? "order-overpay-notice" : "order-below-credit-notice"}
        className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-navy focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400"
      >
        <p>{info ? orderOverpayCopy(info, hasInlineReturns) : credit?.copy}</p>
        <div className="mt-2 flex gap-2">
          {info && hasInlineReturns && (
            <Button
              variant="secondary"
              size="sm"
              className="h-11"
              onClick={() => setReturnOpen(true)}
            >
              Record a return
            </Button>
          )}
          {credit?.href && (
            <Link
              href={credit.href}
              className="inline-flex h-11 items-center rounded-md border px-3"
            >
              {credit.href.startsWith("/credit-notes")
                ? "Open the credit memo"
                : "Open the invoice"}
            </Link>
          )}
          <Button
            variant="ghost"
            size="sm"
            className="h-11"
            onClick={() => {
              setInfo(null);
              setCredit(null);
            }}
          >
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
    ) : null;

  const node = (
    <>
      {overpayNode}
      {sync.node}
    </>
  );
  return { capture, ownsToast, ack: sync.ack, node };
}
