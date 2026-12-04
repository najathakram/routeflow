"use client";

import * as React from "react";
import Link from "next/link";
import { Button } from "@routeflow/ui/web";
import type { UpdateFromOrderApply, UpdateFromOrderInvoiceBlock } from "@routeflow/types";
import { useOptionalAuth } from "@/lib/auth-context";
import { seesStaffControls } from "@/lib/default-unit-line";
import { parseUpdateFromOrderError } from "@/lib/api/update-from-order";
import { UpdateFromOrderSheet } from "../../../invoices/[id]/_components/UpdateFromOrderSheet";

/** Decision 2026-12-04 box 3, staff edit copy (fixed; never the server's text). */
const STAFF_COPY =
  "Not saved. This order's invoice doesn't match its items, so this change can't reach it. Open the invoice and update it from the order, then save again.";

/**
 * B1659 PR-C2, beta re-cut A (i): a refused staff edit (409 ORDER_INVOICES_NEED_REVIEW) opens "Update from order" IN
 * PLACE over the edit form, so the typed edits stay. The sheet's commit re-runs the page's own save with `ack()` spread
 * into its body (the `invoiceUpdate` block, one request; the sentEdit.ack() pattern). With no single draft to update the
 * notice links to the invoice (O-09). Composed into useOrderOverpayGuard, so orders/[id]/page.tsx (ratchet row) grows by
 * nothing. Drivers and buyers fall through to the global toast.
 */
export function useOrderInvoiceSyncGuard(
  order: { invoices?: Array<{ id: string; status: string }> } | undefined,
  editing = true,
  resave?: () => void,
) {
  const staff = seesStaffControls(useOptionalAuth()?.user?.role);
  const [shown, setShown] = React.useState(false);
  const [sheetOpen, setSheetOpen] = React.useState(false);
  const [sheetError, setSheetError] = React.useState<unknown>(null);
  const blockRef = React.useRef<UpdateFromOrderInvoiceBlock | null>(null);
  const noticeRef = React.useRef<HTMLDivElement>(null);
  const live = (order?.invoices ?? []).filter((i) => i.status !== "VOID");
  const drafts = live.filter((i) => i.status === "DRAFT");
  const draftId = drafts.length === 1 ? drafts[0].id : null;

  React.useEffect(() => {
    if (editing) return;
    setShown(false);
    setSheetOpen(false);
    setSheetError(null);
  }, [editing]);
  React.useEffect(() => {
    if (shown) noticeRef.current?.scrollIntoView?.({ block: "center", behavior: "smooth" });
  }, [shown]);

  const needsReview = (err: unknown) =>
    (err as { response?: { status?: number; data?: { code?: unknown } } } | null)?.response?.data
      ?.code === "ORDER_INVOICES_NEED_REVIEW";
  const ownsToast = (err: unknown): boolean =>
    editing &&
    staff &&
    (needsReview(err) || (sheetOpen && parseUpdateFromOrderError(err) !== null));
  const capture = (err: unknown): boolean => {
    if (!ownsToast(err)) return false;
    if (needsReview(err)) {
      setShown(true);
      setSheetOpen(draftId !== null);
      setSheetError(null);
    } else setSheetError(err);
    return true;
  };
  /** Spread into the order save: the block once, for the save the sheet started. */
  const ack = (): { invoiceUpdate?: UpdateFromOrderInvoiceBlock } => {
    const block = blockRef.current;
    blockRef.current = null;
    return block ? { invoiceUpdate: block } : {};
  };
  const onCommit = (body: UpdateFromOrderApply) => {
    if (!draftId) return;
    blockRef.current = { ...body, invoiceId: draftId };
    setSheetError(null);
    resave?.();
    blockRef.current = null; // the save reads it synchronously; a latched second click must not leave it for a later save
  };

  const node = shown ? (
    <div
      ref={noticeRef}
      role="alert"
      data-testid="order-invoice-sync-notice"
      className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-navy"
    >
      <p>{STAFF_COPY}</p>
      <div className="mt-2 flex flex-wrap gap-2">
        {draftId ? (
          <Button variant="secondary" size="sm" className="h-11" onClick={() => setSheetOpen(true)}>
            Update from order
          </Button>
        ) : live[0] ? (
          <Link
            href={`/invoices/${live[0].id}`}
            className="inline-flex h-11 items-center rounded-md border px-3 font-medium"
          >
            Open invoice
          </Link>
        ) : null}
        <Button variant="ghost" size="sm" className="h-11" onClick={() => setShown(false)}>
          Dismiss
        </Button>
      </div>
      {draftId && (
        <UpdateFromOrderSheet
          invoiceId={draftId}
          open={sheetOpen}
          onClose={() => setSheetOpen(false)}
          commitLabel="Update invoice and save"
          onCommit={onCommit}
          error={sheetError}
        />
      )}
    </div>
  ) : null;

  return { capture, ownsToast, ack, node };
}
