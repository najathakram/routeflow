"use client";

import * as React from "react";
import Link from "next/link";
import type { PaidCutChoice } from "@routeflow/types";
import { Button } from "@routeflow/ui/web";
import { PaidCutQuestion } from "@/components/PaidCutQuestion";
import { paidCutOf } from "@/lib/paid-cut";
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

/** W-3353: which edit a save carries, to send an answer only with the one the server asked about. */
const editOf = (b: Record<string, unknown>) =>
  JSON.stringify([b.items, b.shippingFee, b.appliedCreditNotes, b.expectedRevisionNumber]);

/** What the refused save had acknowledged once: it goes again with the answer, or the server asks for it again. */
function acknowledgedIn(err: unknown): Record<string, unknown> {
  const raw = (err as { config?: { data?: unknown } }).config?.data;
  const body = typeof raw === "string" ? JSON.parse(raw) : {};
  const keys = ["restrictionOverrides", "warningHash", "invoiceUpdate"].filter((k) => k in body);
  return Object.fromEntries(keys.map((k) => [k, body[k]]));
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
  // W-3353: nothing is preselected, and only the notice's own button sends the answer.
  const [pick, setPick] = React.useState<PaidCutChoice["answer"]>();
  const lastEdit = React.useRef("");
  const asked = React.useRef<{ edit: string; carried: Record<string, unknown> } | undefined>(
    undefined,
  );
  const sending = React.useRef<PaidCutChoice | undefined>(undefined);
  const ask = info?.choices && { ...info, choices: info.choices };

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
      setPick(undefined);
      if (parsed?.choices) asked.current = { edit: lastEdit.current, carried: acknowledgedIn(err) };
      setCredit(below);
      sync.dismissSheet(); // the open sheet must not hide this notice
    }
    return parsed !== null || below !== null || sync.capture(err);
  };
  /** `meta.localErrorToast` predicate for the edit-save mutation: skip the global toast when the notice shows. */
  const ownsToast = (err: unknown): boolean =>
    (editing && (parseOrderEditWouldOverpay(err) !== null || linked(err) !== null)) ||
    sync.ownsToast(err);

  /** The page's save spreads this into its body; `body` says which edit is being saved. */
  const ack = (body: Record<string, unknown> = {}) => {
    lastEdit.current = editOf(body);
    const paidCut = asked.current?.edit === lastEdit.current ? sending.current : undefined;
    return { ...sync.ack(), ...(paidCut ? { ...asked.current?.carried, paidCut } : {}) };
  };
  const saveWithChoice = () => {
    if (!ask || !pick) return;
    sending.current = paidCutOf(pick, ask.choices);
    resave?.();
    sending.current = undefined;
  };

  const overpayNode =
    info || credit ? (
      <div
        // a question takes the focus itself, so a screen reader hears it with its choices
        ref={ask ? undefined : noticeRef}
        role={ask ? undefined : "alert"}
        tabIndex={ask ? undefined : -1}
        data-testid={info ? "order-overpay-notice" : "order-below-credit-notice"}
        className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-navy focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400"
      >
        {ask ? (
          <PaidCutQuestion
            ref={noticeRef}
            paid={ask.paid as number}
            total={ask.projectedTotal as number}
            choices={ask.choices}
            changed={ask.changed}
            value={pick}
            onChange={setPick}
          />
        ) : (
          <p>{info ? orderOverpayCopy(info, hasInlineReturns) : credit?.copy}</p>
        )}
        <div className="mt-2 flex flex-wrap gap-2">
          {ask && (
            <Button size="sm" className="h-11" disabled={!pick} onClick={saveWithChoice}>
              Save with this choice
            </Button>
          )}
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
  return { capture, ownsToast, ack, node };
}
