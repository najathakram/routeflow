import { InvoiceStatus } from "@prisma/client";
import type { InvoicesService } from "../invoices/invoices.service";
import { RECONCILE_PARTIALS } from "../invoices/invoice-partition";
import type { OutOfStepReason } from "../invoices/invoice-order-match";
import type { InvoiceRestated } from "@routeflow/types";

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
 * OrdersService.reconcileOrderAfterEdit, as documented where its invoice half lives:
 *
 * B215: the CONVERGENT post-fold tail of an item edit. Exactly what `updateOrderItems` ran
 * after its fold transaction, in the same order: the invoice resync / draft-invoice reconcile
 * choice, then the Serializable credit-note sync + settle. Every step here is idempotent, so
 * this may run N times for ONE fold — which is the point: a replayed merge re-runs it (see
 * `replayMergeReconcile`) instead of leaving the order's invoice and applied credits out of
 * sync forever. The status event is NOT convergent — it deliberately stays in `updateOrderItems`
 * (the revision snapshot rides the fold tx).
 *
 * `appliedCreditNotes === undefined` means "DO NOT call syncOrderCreditSelections at all — leave
 * the stored selection exactly as it is": a non-staff caller, a request that sent no selection,
 * or (B215/R1, round 2) an UNVERIFIED replay, whose body is not provably the cart the fold
 * applied and therefore must not re-point this order's credits. The settle still runs in every
 * case, since credits are payment-level and settling is convergent. The skip is explicit here
 * (the `!== undefined` guard below) rather than delegated to `syncOrderCreditSelections`'s own
 * `undefined` early-return, so the contract is readable at the call site that depends on it.
 * `routing` is passed in, not derived here: see order-edit-invoice-sync.ts.
 */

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
    /** W-2172: a stamped-line answer moves no money: no resync, no price follow. */
    skipInvoiceSync?: boolean;
    leaveIssued?: boolean; // W-2915: a switched-off person's edit writes drafts only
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
      const resynced = await (routing.leaveIssued
        ? invoices.resyncOrderInvoicesForEdit(orderId, undefined, undefined, actor, undefined, true)
        : actor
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
      ...(routing.leaveIssued ? { leaveIssued: true } : {}),
    });
    rebuilt = res !== null && res !== RECONCILE_PARTIALS;
  }
  // SA-760 Q-760-1 (owner 10-10): where no rebuild restated the invoices, a staff edit's PRICE changes reach
  // the order's DRAFT partials (price only, under the R-1 lock order); issued partials never change.
  const followed = staffEdit && !rebuilt ? await invoices.followPartialPrices(orderId) : null;
  const issuedPartialsUnchanged = followed?.issuedPartialsUnchanged ?? [];
  return {
    issuedPartialsUnchanged,
    ...(invoiceOutOfStep ? { invoiceOutOfStep } : {}),
    ...(invoicesRestated.length > 0 ? { invoicesRestated } : {}),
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

/** The edit response: the order, plus what its invoices did not follow (SA-760 Q-760-1 partials, B1659 marker). */
export function withEditNotices<T>(edited: T, synced: InvoiceSyncResult) {
  const { issuedPartialsUnchanged, invoiceOutOfStep, invoicesRestated } = synced;
  const restated = invoicesRestated && invoicesRestated.length > 0 ? invoicesRestated : undefined;
  if (issuedPartialsUnchanged.length === 0 && !invoiceOutOfStep && !restated) return edited; // as master: the order alone
  return {
    ...(edited as object),
    ...(issuedPartialsUnchanged.length > 0 ? { issuedPartialsUnchanged } : {}),
    ...(invoiceOutOfStep ? { invoiceOutOfStep } : {}),
    ...(restated ? { invoicesRestated: restated } : {}),
  };
}
