"use client";

import * as React from "react";
import Link from "next/link";
import { Button } from "@routeflow/ui/web";
import {
  API_ERROR_CODES,
  type OrderEditNextStep,
  type UpdateFromOrderApply,
  type UpdateFromOrderInvoiceBlock,
  type UpdateFromOrderPreview,
} from "@routeflow/types";
import { useOptionalAuth } from "@/lib/auth-context";
import { seesStaffControls } from "@/lib/default-unit-line";
import {
  dryRunOrderEdit,
  invoicePreviewOf,
  isUnitAwareLine,
  parseUpdateFromOrderError,
  refusedRequestBody,
  type LineChoices,
  type OrderEditSource,
} from "@/lib/api/update-from-order";
import { UpdateFromOrderSheet } from "../../../invoices/[id]/_components/UpdateFromOrderSheet";
import { newestDraftId } from "./InvoicesNeedReviewBadge";
import { OUT_OF_STEP_NOTICE_COPY, outOfStepOf, type OutOfStepInvoice } from "./invoice-out-of-step";

/** Decision 2026-12-04 box 3, staff edit copy (fixed; never the server's text). */
const STAFF_COPY =
  "Not saved. This order's invoice doesn't match its items, so this change can't reach it. Open the invoice and update it from the order, then save again.";

/** lens-1636 / lens-1644 note 12: the refusal's only way out is the invoice itself, so no combined confirm is offered. */
const CHANGE_INVOICE_COPY =
  "Not saved. Changes to this order can't reach its invoices. Make the change on the invoice itself.";

/** Beta O-01/O-17: no preview came back, so the invoice opens in another tab and the typed edits stay in this one. */
const NO_PREVIEW_COPY =
  "This order's invoice doesn't match it, so your changes aren't saved yet. Open the invoice, choose Update from order, then come back and save. Your changes stay here.";

/**
 * B1659 PR-C2, beta re-cut A (i): a refused staff edit (409 ORDER_INVOICES_NEED_REVIEW) opens "Update from order" IN
 * PLACE over the edit form, so the typed edits stay. The sheet's commit re-runs the page's own save with `ack()` spread
 * into its body (the `invoiceUpdate` block, one request; the sentEdit.ack() pattern). With no single draft to update the
 * notice links to the invoice (O-09). Composed into useOrderOverpayGuard, so orders/[id]/page.tsx (ratchet row) grows by
 * nothing. Drivers and buyers fall through to the global toast.
 */
export function useOrderInvoiceSyncGuard(
  order: { id?: string; invoices?: ReadonlyArray<OutOfStepInvoice> } | undefined,
  editing = true,
  resave?: () => void,
) {
  const staff = seesStaffControls(useOptionalAuth()?.user?.role);
  const [shown, setShown] = React.useState(false);
  const [sheetOpen, setSheetOpen] = React.useState(false);
  const [sheetError, setSheetError] = React.useState<unknown>(null);
  // The refusal's own preview and request body: the sheet starts from the preview and each dry run re-sends the body.
  const [refusal, setRefusal] = React.useState<{
    preview: UpdateFromOrderPreview;
    body: Record<string, unknown>;
  } | null>(null);
  const [committing, setCommitting] = React.useState(false);
  // The server's step for this refusal is the invoice itself (a preview whose own refusal is set counts), never the sheet.
  const [changeInvoice, setChangeInvoice] = React.useState(false);
  // The invoice the server's judge named in the 409 (R-1577); the browser's own pick below is only the fallback.
  const [namedId, setNamedId] = React.useState<string | null>(null);
  const blockRef = React.useRef<{
    block: UpdateFromOrderInvoiceBlock;
    carried: Record<string, unknown>;
  } | null>(null);
  const noticeRef = React.useRef<HTMLDivElement>(null);
  const live = (order?.invoices ?? []).filter((i) => i.status !== "VOID");
  // With no preview to review, the link opens the draft that needs updating, else the first live invoice.
  const newestDraft = newestDraftId(live);
  const linkTarget = live.find((i) => i.id === newestDraft) ?? live[0];
  const orderId = order?.id;
  const edit = React.useMemo<OrderEditSource | undefined>(
    () =>
      refusal && orderId
        ? {
            initialPreview: refusal.preview,
            dryRun: (choices: LineChoices) =>
              dryRunOrderEdit(orderId, refusal.body, refusal.preview.invoiceId, choices),
          }
        : undefined,
    [refusal, orderId],
  );
  const draftId = edit?.initialPreview.invoiceId ?? null;
  // No draft to update and a SENT or paid invoice instead: its own fixed words (a refusal with a preview is a draft case).
  const named = namedId ? live.find((i) => i.id === namedId) : undefined;
  // An unlisted named invoice leaves the words general (the link still goes to it); none named keeps the browser's pick.
  const outOfStep = draftId
    ? null
    : namedId
      ? outOfStepOf(named ? [named] : [])
      : outOfStepOf(order?.invoices);

  React.useEffect(() => {
    if (editing) return;
    setShown(false);
    setSheetOpen(false);
    setSheetError(null);
    setRefusal(null);
    setNamedId(null);
    setChangeInvoice(false);
    setCommitting(false);
  }, [editing]);
  React.useEffect(() => {
    if (shown) noticeRef.current?.scrollIntoView?.({ block: "center", behavior: "smooth" });
  }, [shown]);

  const needsReview = (err: unknown) =>
    (err as { response?: { status?: number; data?: { code?: unknown } } } | null)?.response?.data
      ?.code === API_ERROR_CODES.ORDER_INVOICES_NEED_REVIEW;
  const ownsToast = (err: unknown): boolean =>
    editing &&
    staff &&
    (needsReview(err) ||
      (sheetOpen && (parseUpdateFromOrderError(err) !== null || isUnitAwareLine(err))));
  const capture = (err: unknown): boolean => {
    setCommitting(false); // the combined save answered
    if (!ownsToast(err)) {
      setSheetOpen(false); // another notice or dialog owns this refusal: it must not sit behind the sheet
      return false;
    }
    if (needsReview(err)) {
      const preview = invoicePreviewOf(err);
      const body = refusedRequestBody(err);
      const data = (err as { response?: { data?: { invoiceId?: unknown; nextStep?: unknown } } })
        .response?.data;
      // lens-1636: the server names the step. Only a preview the sheet will take, on an UPDATE_FROM_ORDER step, gets the confirm.
      const invoiceItself: OrderEditNextStep = "CHANGE_INVOICE";
      const toInvoice = data?.nextStep === invoiceItself || !!preview?.refusal;
      const usable = !!preview && !!body && !toInvoice;
      setRefusal(usable ? { preview, body } : null);
      setChangeInvoice(toInvoice);
      const named = data?.invoiceId;
      setNamedId(
        typeof named === "string" && named ? named : preview?.refusal ? preview.invoiceId : null,
      );
      setShown(true);
      setSheetOpen(usable);
      setSheetError(null);
    } else setSheetError(err);
    return true;
  };
  /**
   * Spread into the order save, once, for the save the sheet started: the block, and the refused edit's own one-time
   * restriction acknowledgement, so the confirm is the same request the dry run priced.
   */
  const ack = (): Record<string, unknown> & { invoiceUpdate?: UpdateFromOrderInvoiceBlock } => {
    const sent = blockRef.current;
    blockRef.current = null;
    return sent ? { ...sent.carried, invoiceUpdate: sent.block } : {};
  };
  const onCommit = (body: UpdateFromOrderApply) => {
    if (!draftId) return;
    const carried: Record<string, unknown> = {};
    for (const k of ["restrictionOverrides", "warningHash"]) {
      if (refusal && k in refusal.body) carried[k] = refusal.body[k];
    }
    blockRef.current = { block: { ...body, invoiceId: draftId }, carried };
    setCommitting(true);
    setSheetError(null);
    resave?.();
    // The save reads the block synchronously through ack(). If it is still here the page returned before sending (latch
    // held, locked line, missing reason, nothing to save): nothing is running, so the button must not stick on Saving.
    if (blockRef.current) setCommitting(false);
    blockRef.current = null; // a latched second click must not leave it for a later save
  };

  const node = shown ? (
    <div
      ref={noticeRef}
      role="alert"
      data-testid="order-invoice-sync-notice"
      className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-navy"
    >
      <p>
        {outOfStep
          ? OUT_OF_STEP_NOTICE_COPY[outOfStep.kind]
          : changeInvoice
            ? CHANGE_INVOICE_COPY
            : draftId
              ? STAFF_COPY
              : NO_PREVIEW_COPY}
      </p>
      <div className="mt-2 flex flex-wrap gap-2">
        {draftId ? (
          <Button variant="secondary" size="sm" className="h-11" onClick={() => setSheetOpen(true)}>
            Update from order
          </Button>
        ) : namedId || outOfStep || linkTarget ? (
          <Link
            href={`/invoices/${namedId ?? outOfStep?.invoiceId ?? linkTarget?.id}`}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex h-11 items-center rounded-md border px-3 font-medium"
          >
            Open invoice
          </Link>
        ) : null}
        <Button variant="ghost" size="sm" className="h-11" onClick={() => setShown(false)}>
          {changeInvoice ? "Close" : "Dismiss"}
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
          edit={edit}
          busy={committing}
        />
      )}
    </div>
  ) : null;

  const dismissSheet = () => {
    setSheetOpen(false);
    setCommitting(false);
  };
  return { capture, ownsToast, ack, node, dismissSheet };
}
