import { InvoiceStatus } from "@prisma/client";
import { isTerminalOrderStatus } from "../common/terminal-order-statuses";
import type { HeldCounts } from "../orders/merge-idempotency";
import type { Projected } from "../orders/edit-overpay-judge";
import { orderToBill } from "./invoice-line-name";
import { invoicesNeedReview, isSoleBillingDraftIn } from "./invoice-partition";
import { readRouteHeldBasis, remainingToBill } from "./remaining-to-bill";
import { handFeeIds } from "./resync-plan";
import { paidByDiscounts } from "./order-edit-revert-set";
import {
  readOnlySplitDeps,
  splitDraftPairs,
  type SplitReconcileDeps,
  type DraftReconcileOpts,
} from "./split-draft-reconcile";

/**
 * Which one invoice the pre-delivery reconcile rebuilds when there is no split: the open draft, else a sole issued
 * deposit mirror. `partial`: it is not the order's only billing draft, so it keeps its lines and fee. NULL: none.
 * The writer and the credit floor's plan both ask here (W-2635). `paidDeposit` (W-3647): one paid by its discounts too.
 */
export async function soleDraftTarget(
  db: any,
  orderId: string,
  openDraft: any,
  paidDeposit?: boolean,
) {
  let draft = openDraft;
  let isDepositMirror = false;
  if (!draft) {
    const orderGate = await db.order.findFirst({
      where: { id: orderId }, // discount-source: exempt (an order status gate; no mode read)
      select: { status: true },
    });
    if (orderGate && !isTerminalOrderStatus(orderGate.status)) {
      const nonVoid = await db.invoice.findMany({
        where: { orderId, status: { not: InvoiceStatus.VOID } },
        include: { payments: true, items: true },
      });
      const DEPOSIT_MIRROR_STATUSES: InvoiceStatus[] = [
        InvoiceStatus.SENT,
        InvoiceStatus.VIEWED,
        InvoiceStatus.PARTIAL,
        InvoiceStatus.OVERDUE,
      ];
      if (
        nonVoid.length === 1 &&
        nonVoid[0].deliveryBatchId == null &&
        nonVoid[0].depositPercent != null &&
        (DEPOSIT_MIRROR_STATUSES.includes(nonVoid[0].status) ||
          (paidDeposit && paidByDiscounts(nonVoid[0])))
      ) {
        draft = nonVoid[0];
        isDepositMirror = true;
      }
    }
  }
  if (!draft) return null;
  const partial = !isDepositMirror && !(await isSoleBillingDraftIn(db, orderId, draft.id)); // SA-681
  return { draft, isDepositMirror, partial };
}

/**
 * W-2846: what a finished order's one open, short draft bills: its counts plus what the remainder invoice would have
 * billed. Undefined, and the remainder gets that invoice as before: nothing is left, the draft needs a review, or a
 * line it doesn't hold belongs on another invoice (a SEPARATE_INVOICE category).
 */
export async function finishedCounts(
  db: any,
  order: any,
  items: ReadonlyArray<{ orderItemId?: string | null }>,
  finish: DraftReconcileOpts["finish"],
): Promise<HeldCounts | undefined> {
  if (!finish || (await invoicesNeedReview(db, order.id))) return undefined;
  const lines: any[] = order.lineItems;
  const { basis, routeLines } = await readRouteHeldBasis(
    db,
    order.id,
    order.tenantId,
    finish.handOver,
  );
  const left = (li: any) => Math.max(0, remainingToBill(li, basis, "routeHeld", routeLines));
  const rest = lines.filter((li) => left(li) > 0.001);
  const elsewhere = rest.some((li) => !items.some((it) => it.orderItemId === li.id));
  const all = lines.map((li) => ({ li, remainingQty: 1 }));
  const groups = elsewhere ? await readOnlySplitDeps.groupOrderLinesForInvoicing(all, db) : [];
  if (rest.length === 0 || groups.length > 1) return undefined;
  return new Map(lines.map((li) => [li.id, Number(li.invoicedQty) + left(li)]));
}

/** W-2635: what the pre-delivery reconcile would write on each invoice it rebuilds, by its own branches. Reads only. */
export async function planOrderDraft(
  deps: SplitReconcileDeps & { findOpenOrderDraft(orderId: string, tx: any): Promise<any> },
  orderId: string,
  db: any,
  held?: HeldCounts,
): Promise<Projected[]> {
  let plan: { order: any; pairs: Array<{ draft: any; lines: any[] }> } | null =
    await splitDraftPairs(deps, orderId, db);
  if (!plan) {
    const open = await deps.findOpenOrderDraft(orderId, db);
    const target = await soleDraftTarget(db, orderId, open, true); // a paid one gets here only in a save that takes it along
    if (!target || target.partial) return []; // nothing is rebuilt
    const order = await orderToBill(db, { id: orderId });
    const draft = await db.invoice.findUnique({
      where: { id: target.draft.id },
      include: { items: true },
    });
    if (!order || !draft) return [];
    plan = { order, pairs: [{ draft, lines: order.lineItems }] }; // every live line, links ignored
  }
  const feeIds = await handFeeIds(db, plan.order, ...plan.pairs.map((p) => p.draft));
  const rows = await deps.rebuildSiblingDrafts(
    plan.order,
    plan.pairs.map((p) => ({ ...p, feeIds })),
    "order",
    db,
    { preserveStatus: true, planOnly: true, held },
  );
  return rows.map(({ id, total, given, kept }) => ({
    invoiceId: id,
    projectedTotal: total,
    given,
    kept,
  }));
}
