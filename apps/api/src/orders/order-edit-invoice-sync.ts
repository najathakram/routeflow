import { roundMoney } from "@routeflow/pricing";
import { InvoiceStatus } from "@prisma/client";
import type { InvoicesService } from "../invoices/invoices.service";
import { RECONCILE_KEPT, RECONCILE_PARTIALS } from "../invoices/invoice-partition";
import type { InvoiceOutOfStepReason, InvoiceRestated } from "@routeflow/types";
import { emailedByInvoice } from "../invoices/invoice-send-state";
import { staleDraftsOf } from "../invoices/split-draft-reconcile";
import { billedCounts, shortDraftOf, type HeldCounts } from "./merge-idempotency";

/** B1659: a post-commit invoice update that did not happen. Never a plain success: the response carries it. */
export interface InvoiceOutOfStep {
  invoiceId: string;
  reason: InvoiceOutOfStepReason;
}

/** What a change request approved at the stop answers. */
export type MergedAtStop = { merged: true; subtotal: number; tax: number; total: number } & {
  invoiceOutOfStep?: InvoiceOutOfStep;
};

/** After a change request approved at the stop: the draft follows in lockstep, never by a new money formula. */
export const followAtStop = async (
  invoices: Pick<InvoicesService, "reconcileOrderDraftInvoice" | "followPartialPrices">,
  order: { id: string; lineItems: Parameters<typeof shortDraftOf>[0] },
  held: HeldCounts | undefined,
  unbilled?: number,
) => {
  const synced = await invoices.reconcileOrderDraftInvoice(order.id, {
    basis: "order",
    shortDraftIsPartial: shortDraftOf(order.lineItems), // B1659 R9, W-2667
    held,
    owed: true,
    unbilled,
  });
  if (unbilled && (!synced || synced === RECONCILE_PARTIALS))
    await invoices.followPartialPrices(order.id, undefined, [], unbilled);
  return synced;
};

/** W-2846: the marker for an invoice a door left as it is. */
export const leftInvoice = (invoiceId?: string): { invoiceOutOfStep?: InvoiceOutOfStep } =>
  invoiceId ? { invoiceOutOfStep: { invoiceId, reason: "RESYNC_BAILED" } } : {};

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
 * `behind` (W-3086): the invoices that did not match the order before the edit; of the drafts only these are reported.
 */
export function restatedOf(rows?: any[] | null, behind: any[] = []): InvoiceRestated[] {
  const out: InvoiceRestated[] = [];
  for (const r of rows ?? []) {
    const from = r?.restatedFrom ?? behind.find((p) => p.draft.id === r?.id)?.draft;
    if (!from) continue;
    const totalBefore = Number(from.total);
    const totalAfter = Number(r.total);
    // W-2591: an invoice can keep its total and still have money move (extra into credit, a picked memo paying): reported too
    if (totalBefore === totalAfter && !r.creditCreated && !r.creditReturned && !r.memoUsed)
      continue;
    out.push({
      invoiceId: r.id,
      invoiceNumber: r.invoiceNumber ?? null,
      fromStatus: from.status,
      toStatus: r.status,
      totalBefore,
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
  tenantId?: string | null;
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
    /** W-2172: a stamped-line answer moves no money: no resync, no price follow. */
    skipInvoiceSync?: boolean;
    /** W-2667: not delivered, and the held lines read as not partly billed (the edit judge says so). */
    fullyBilledBefore?: boolean;
    /** W-2846: the lines billed short before the edit: a draft rebuilt here bills no more of them. */
    heldCounts?: HeldCounts;
    /** W-2846: the edit was saved and this invoice left as it was; it no longer matches the order. */
    keptInvoiceId?: string;
    linesBefore?: any[]; // W-2938: the order lines before this edit
    split?: boolean; // W-2938: kept because the order was split after an edit
    /** W-2846: this edit asked more of the invoices than they bill; said when the part drafts below stay as they are. */
    owedInvoiceId?: string;
    otherKeptId?: string; // W-2783: its lines went back onto the order
    unbilled?: number; // W-3086: `unbilledDiscount` before the edit
    behind?: any[]; // W-3086: what did not match the order before it
    feeSent?: boolean; // W-3591: this edit sent the order's shipping
  },
  actor: string | null,
  staffEdit: boolean,
  report?: InvoiceSyncReport,
): Promise<InvoiceSyncResult> {
  if (routing.skipInvoiceSync) return { issuedPartialsUnchanged: [] };
  const { unbilled } = routing;
  let rebuilt = true; // did a rebuild path restate the invoices? (else the partials follow price edits)
  let invoiceOutOfStep: InvoiceOutOfStep | undefined;
  let invoicesRestated: InvoiceRestated[] = [];
  let partDrafts = !!(routing.restatedInTx || routing.postDeliveryEdit); // may one be left behind?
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
    invoicesRestated = restatedOf(routing.restatedRows, routing.behind);
    if (routing.keptInvoiceId)
      invoiceOutOfStep = { invoiceId: routing.keptInvoiceId, reason: "RESYNC_BAILED" };
  } else if (routing.postDeliveryEdit) {
    if (!routing.skipInPlaceResync) {
      const resynced = await (actor
        ? invoices.resyncOrderInvoicesForEdit(orderId, unbilled, undefined, undefined, actor)
        : invoices.resyncOrderInvoicesForEdit(orderId, unbilled));
      rebuilt = resynced !== null; // null: nothing linked, or an unclean partition (bailed)
      invoicesRestated = restatedOf(resynced, routing.behind);
      if (!rebuilt) invoiceOutOfStep = await reportBail(orderId, report);
    } else {
      rebuilt = false; // partially invoiced and in step (the judge's PART_IN_STEP): the in-place re-sync is skipped
      if (routing.owedInvoiceId)
        invoiceOutOfStep = { invoiceId: routing.owedInvoiceId, reason: "RESYNC_BAILED" }; // W-2846
    }
  } else {
    const res = await invoices.reconcileOrderDraftInvoice(orderId, {
      basis: "order",
      ...(actor ? { actor } : {}),
      ...(routing.fullyBilledBefore ? { shortDraftIsPartial: false } : {}), // W-2667: part drafts follow
      ...(routing.heldCounts ? { held: routing.heldCounts } : {}),
      owed: true, // W-2846: with what an earlier save could not bill
      unbilled,
    });
    rebuilt = res !== null && res !== RECONCILE_PARTIALS;
    if (res === RECONCILE_KEPT) invoiceOutOfStep = await reportBail(orderId, report);
    partDrafts = res === RECONCILE_PARTIALS;
  }
  // SA-760 Q-760-1 (owner 10-10): where no rebuild restated the invoices, a staff edit's PRICE changes reach
  // the order's DRAFT partials (price only, under the R-1 lock order); issued partials never change.
  // W-3086: whoever edits, goods that left unbilled give their discount to the drafts (an empty `drop` re-prices nothing)
  const gives = [undefined, staffEdit ? undefined : [], routing.unbilled] as const;
  // W-2938: drafts the save left as they are still take a price this save changed, each at its own quantity
  const only = routing.keptInvoiceId
    ? await repriced(report!.db, orderId, routing.linesBefore)
    : undefined;
  const follows = only ? staffEdit && only.length > 0 : !rebuilt && (staffEdit || routing.unbilled);
  const followed = follows ? await invoices.followPartialPrices(orderId, ...gives, only) : null;
  const issuedPartialsUnchanged = followed?.issuedPartialsUnchanged ?? [];
  invoicesRestated.push(...restatedOf(followed?.rows, routing.behind));
  if (routing.keptInvoiceId && followed?.rows.length)
    invoiceOutOfStep = await reportStale(orderId, !!routing.fullyBilledBefore, report);
  if (!rebuilt && partDrafts && staffEdit && routing.feeSent && report) {
    const fee = await shippingFollows(invoices, orderId, [unbilled, actor], report);
    invoicesRestated.push(...restatedOf(fee.rows, routing.behind));
    invoiceOutOfStep ??= leftInvoice(fee.leftId).invoiceOutOfStep;
  }
  // after the price follow, so a price it just wrote doesn't read as missed
  // W-2667: a hand-split draft left behind is named, whichever path left it
  // advisory and after the commit: a failed read never fails a saved order
  if (partDrafts)
    invoiceOutOfStep ??= await reportStale(orderId, !!routing.fullyBilledBefore, report).catch(
      (e) => void report?.logger.error(`W-2667: order ${orderId}: drafts not checked: ${e}`),
    );
  // W-2846: this edit asked more of the part drafts than they bill, and they stayed as they are
  if (partDrafts && !routing.restatedInTx && !routing.postDeliveryEdit && routing.owedInvoiceId)
    invoiceOutOfStep ??= { invoiceId: routing.owedInvoiceId, reason: "RESYNC_BAILED" };
  // W-3650: only an invoice that was really emailed is with the customer
  const issued = invoicesRestated.filter((r) => r.fromStatus !== InvoiceStatus.DRAFT);
  if (staffEdit && report && issued.length) {
    const ids = issued.map((r) => r.invoiceId);
    const emailed = await emailedByInvoice(report.db, report.tenantId, ids);
    for (const r of issued) if (emailed.get(r.invoiceId)) r.emailed = true;
  }
  if (routing.otherKeptId)
    invoiceOutOfStep = { invoiceId: routing.otherKeptId, reason: "OTHER_INVOICE_KEPT" };
  return {
    issuedPartialsUnchanged,
    ...(invoiceOutOfStep ? { invoiceOutOfStep } : {}),
    ...(invoicesRestated.length > 0 ? { invoicesRestated } : {}),
  };
}

/** W-3591: a part-billed order's shipping goes on by the usual rebuild, each line at what is billed now; else nothing moves. */
async function shippingFollows(
  invoices: InvoicesService,
  id: string,
  [unbilled, actor]: [number | undefined, string | null],
  { db, logger }: InvoiceSyncReport,
): Promise<{ rows?: any[]; leftId?: string }> {
  const left: { leftId?: string } = {};
  try {
    const live = { where: { status: { not: InvoiceStatus.VOID } }, orderBy: { createdAt: "asc" } };
    const include = { lineItems: true, invoices: { ...live, include: { payments: live } } };
    const { invoices: bills, ...order } = await db.order.findUnique({ where: { id }, include });
    const sum = (rows: any[], of: string) => rows.reduce((t, r) => t + Number(r[of]), 0);
    const moved = roundMoney(Number(order.shippingFee) - sum(bills, "shippingFee"));
    if (!bills.length || !moved) return {};
    left.leftId = bills[0].id;
    const scope = { resync: true, partials: false, held: billedCounts(order.lineItems) };
    const plan = await invoices.projectEditedInvoiceTotals(db, id, scope);
    const by = sum(plan, "projectedTotal") - sum(bills, "total");
    if (!plan.length || Math.abs(by - moved) > 0.025) return left; // cents of tax aside, only the shipping
    const paid = (of: string) =>
      roundMoney(sum(bills.find((b: any) => b.id === of)?.payments ?? [], "amount"));
    if (moved < 0 && plan.some((p) => roundMoney(p.projectedTotal) < paid(p.invoiceId)))
      return left;
    const more = [undefined, undefined, actor, undefined, undefined, scope.held] as const;
    const rows = await invoices.resyncOrderInvoicesForEdit(id, unbilled, ...more);
    return rows ? { rows } : left;
  } catch (e) {
    logger.error(`W-3591: order ${id}: shipping not put on its invoice: ${e}`);
    return left; // the order is saved
  }
}

/** W-2938: the order lines whose price (or product) is not one the order had before the edit. */
async function repriced(db: any, orderId: string, before: any[] = []): Promise<string[]> {
  const key = (l: any) => `${l.productId ?? l.name}:${Number(l.unitPrice)}`;
  const was = new Set(before.map(key));
  const now: any[] = await db.orderItem.findMany({ where: { orderId } });
  return now.filter((l) => !was.has(key(l))).map((l) => l.id);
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
  const [invoiceId] = await staleDraftsOf(report.db, orderId, billedBefore);
  if (!invoiceId) return undefined;
  report.logger.error(
    `W-2667: order ${orderId} was saved but its draft ${invoiceId} was not updated`,
  );
  return { invoiceId, reason: "RESYNC_BAILED" };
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
