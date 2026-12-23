import { InvoiceStatus } from "@prisma/client";
import type { InvoicesService } from "../invoices/invoices.service";
import { RECONCILE_PARTIALS } from "../invoices/invoice-partition";
import type { OutOfStepReason } from "../invoices/invoice-order-match";
import type { InvoiceLeftAsIs, InvoiceRestated } from "@routeflow/types";
import { staleDraftOf } from "../invoices/split-draft-reconcile";

/** B1659: a post-commit invoice update that did not happen. Never a plain success: the response carries it. */
export interface InvoiceOutOfStep {
  invoiceId: string;
  reason: OutOfStepReason;
}

export interface InvoiceSyncResult {
  issuedPartialsUnchanged: Array<{ invoiceId: string; invoiceNumber: string | null }>;
  invoiceOutOfStep?: InvoiceOutOfStep;
  /** W-1763: issued invoices this edit restated (the total changed or its money moved); set only when non-empty. */
  invoicesRestated?: InvoiceRestated[];
  invoicesLeftAsIs?: InvoiceLeftAsIs[]; // W-2783; set only when non-empty
  orderTotalChangedTo?: number; // W-2783; set only when the sheet showed another order total
}

/**
 * W-1763: the restated rows (from `rebuildSiblingDrafts`, carrying the non-persisted `restatedFrom`) whose stored total
 * changed. A status-only change (every rebuild recomputes status: SENT to OVERDUE, an overpaid PAID to SENT) leaves the
 * customer's total as it was, so it is not reported (unless its money moved). Stored numbers only, no new arithmetic.
 */
export function restatedOf(rows: ReadonlyArray<any> | null | undefined): InvoiceRestated[] {
  const out: InvoiceRestated[] = [];
  for (const r of rows ?? []) {
    const from = r?.restatedFrom;
    if (!from) continue;
    const totalAfter = Number(r.total);
    // W-2591: an invoice can keep its total and still have money move (extra into credit, a picked memo paying): reported too
    if (from.total === totalAfter && !r.creditCreated && !r.creditReturned && !r.memoUsed) continue;
    out.push({
      invoiceId: r.id,
      invoiceNumber: r.invoiceNumber ?? null,
      fromStatus: from.status,
      toStatus: r.status,
      totalBefore: from.total,
      totalAfter,
      ...(r.creditCreated ? { creditCreated: r.creditCreated } : {}), // W-1900
      ...(r.creditReturned ? { creditReturned: r.creditReturned } : {}), // W-2591
      ...(r.creditUsed ? { creditUsed: r.creditUsed } : {}),
      ...(r.memoUsed ? { memoUsed: r.memoUsed } : {}),
    });
  }
  return out;
}

/** Where a bailed post-commit update is reported (B1659): a tenant client for the invoice read, and the error log. */
export interface InvoiceSyncReport {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- a tenant client
  db: any;
  logger: { error(message: string): void };
}

/**
 * The invoice half of OrdersService.reconcileOrderAfterEdit (verbatim move, SA-065: its file sat at its ceiling).
 *
 * `routing` is passed in rather than derived here: `skipInPlaceResync` depends on which line rows the caller can see
 * (the fold holds the PRE-EDIT snapshot; a replay has only current rows), even though the RULE is shared:
 * `shouldSkipInPlaceResync` in merge-idempotency.ts.
 *
 * B1659: the edit judge already refused (in the edit tx) every post-delivery edit that cannot reach the invoices, so a
 * null from the in-place resync here is the race window only (an invoice edit landed between the commit and this
 * call). It is reported, never silent: `invoiceOutOfStep` on the result, one error log, and the detector lists it.
 */
export async function syncInvoicesAfterEdit(
  invoices: InvoicesService,
  orderId: string,
  routing: {
    postDeliveryEdit: boolean;
    skipInPlaceResync: boolean;
    restatedInTx?: boolean;
    restatedRows?: any[]; // W-1763: the in-tx restatement's rebuilt rows
    leftAsIs?: InvoiceLeftAsIs[]; // W-2783: what "Update from order" left as it was, and each draft it moved
    orderTotalChangedTo?: number;
    /** W-2172: a stamped-line answer moves no money: no resync, no price follow. */
    skipInvoiceSync?: boolean;
    /** W-2667: not delivered, and the held lines read as not partly billed (the edit judge says so). */
    fullyBilledBefore?: boolean;
  },
  actor: string | null,
  staffEdit: boolean,
  report?: InvoiceSyncReport,
): Promise<InvoiceSyncResult> {
  if (routing.skipInvoiceSync) return { issuedPartialsUnchanged: [] };
  let rebuilt = true; // did a rebuild path restate the invoices? (else the partials follow price edits)
  let invoiceOutOfStep: InvoiceOutOfStep | undefined;
  let invoicesRestated: InvoiceRestated[] = [];
  // Keep the order's linked invoice(s) in lockstep with the edit.
  //  - Undelivered edit: re-sync the open pending-mirror draft at order basis
  //    (no-op when there's no open draft) — unchanged.
  //  - Post-delivery edit (R1): the order may carry SENT / PAID / delivery-batch
  //    invoices, not just an open draft. Rebuild each in place from the edited
  //    lines at order basis, KEEP payments, recompute status/balance, and re-sync
  //    the regulated ledger — so the invoice tracks the correction and simply shows
  //    the new balance. Never blocks (bails on an unclean partition).
  if (routing.restatedInTx) {
    // SA-1544 (ar) / A9 9.3 item 10: the edit transaction already restated every invoice (a correction), and queued the
    // emits: neither the post-commit resync nor the price follow runs for it.
    rebuilt = true;
    invoicesRestated = restatedOf(routing.restatedRows);
  } else if (routing.postDeliveryEdit) {
    if (!routing.skipInPlaceResync) {
      const resynced = await (actor
        ? invoices.resyncOrderInvoicesForEdit(orderId, undefined, undefined, actor)
        : invoices.resyncOrderInvoicesForEdit(orderId));
      rebuilt = resynced !== null; // null: nothing linked, or an unclean partition (bailed)
      invoicesRestated = restatedOf(resynced);
      if (!rebuilt) invoiceOutOfStep = await reportBail(orderId, report);
    } else {
      rebuilt = false; // partially invoiced and in step (the judge's PART_IN_STEP): the in-place re-sync is skipped
    }
  } else {
    const res = await invoices.reconcileOrderDraftInvoice(orderId, {
      basis: "order",
      ...(actor ? { actor } : {}),
      ...(routing.fullyBilledBefore ? { shortDraftIsPartial: false } : {}), // W-2667: part drafts follow
    });
    rebuilt = res !== null && res !== RECONCILE_PARTIALS;
    if (res === RECONCILE_PARTIALS)
      invoiceOutOfStep = await reportStale(orderId, !!routing.fullyBilledBefore, report);
  }
  // SA-760 Q-760-1 (owner 10-10): where no rebuild restated the invoices, a staff edit's PRICE changes reach
  // the order's DRAFT partials (price only, under the R-1 lock order); issued partials never change.
  const followed = staffEdit && !rebuilt ? await invoices.followPartialPrices(orderId) : null;
  const issuedPartialsUnchanged = followed?.issuedPartialsUnchanged ?? [];
  return {
    issuedPartialsUnchanged,
    ...(invoiceOutOfStep ? { invoiceOutOfStep } : {}),
    ...(invoicesRestated.length > 0 ? { invoicesRestated } : {}),
    ...(routing.leftAsIs?.length ? { invoicesLeftAsIs: routing.leftAsIs } : {}),
    ...(routing.orderTotalChangedTo === undefined
      ? {}
      : { orderTotalChangedTo: routing.orderTotalChangedTo }),
  };
}

/** A null resync on an order that HAS a live invoice: logged once at ERROR, returned as the marker. */
async function reportBail(
  orderId: string,
  report: InvoiceSyncReport | undefined,
): Promise<InvoiceOutOfStep | undefined> {
  if (!report) return undefined;
  const live = await report.db.invoice.findFirst({
    where: { orderId, status: { not: InvoiceStatus.VOID } },
    orderBy: [{ createdAt: "asc" }, { invoiceNumber: "asc" }],
    select: { id: true },
  });
  if (!live) return undefined; // nothing linked: nothing to update
  report.logger.error(
    `B1659: order ${orderId} was saved but its invoice ${live.id} was not updated (the restatement bailed)`,
  );
  return { invoiceId: live.id, reason: "RESYNC_BAILED" };
}

/** W-2667: part drafts nothing rebuilt: the one still billing the old order gets the same marker. */
async function reportStale(
  orderId: string,
  billedBefore: boolean,
  report: InvoiceSyncReport | undefined,
): Promise<InvoiceOutOfStep | undefined> {
  if (!report) return undefined;
  const invoiceId = await staleDraftOf(report.db, orderId, billedBefore);
  if (!invoiceId) return undefined;
  report.logger.error(
    `W-2667: order ${orderId} was saved but its draft ${invoiceId} was not updated`,
  );
  return { invoiceId, reason: "RESYNC_BAILED" };
}

/** The edit response: the order, plus what its invoices did not follow (SA-760 Q-760-1 partials, B1659 marker). */
export function withEditNotices<T>(edited: T, synced: InvoiceSyncResult) {
  const { issuedPartialsUnchanged, invoiceOutOfStep, invoicesRestated, invoicesLeftAsIs } = synced;
  const { orderTotalChangedTo } = synced;
  const restated = invoicesRestated && invoicesRestated.length > 0 ? invoicesRestated : undefined;
  if (
    issuedPartialsUnchanged.length === 0 &&
    !invoiceOutOfStep &&
    !restated &&
    !invoicesLeftAsIs &&
    orderTotalChangedTo === undefined
  )
    return edited; // as master: the order alone
  return {
    ...(edited as object),
    ...(issuedPartialsUnchanged.length > 0 ? { issuedPartialsUnchanged } : {}),
    ...(invoiceOutOfStep ? { invoiceOutOfStep } : {}),
    ...(restated ? { invoicesRestated: restated } : {}),
    ...(invoicesLeftAsIs ? { invoicesLeftAsIs } : {}),
    ...(orderTotalChangedTo === undefined ? {} : { orderTotalChangedTo }),
  };
}
