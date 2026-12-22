import { InvoiceStatus } from "@prisma/client";
import { isTerminalOrderStatus } from "../common/terminal-order-statuses";
import { ORDER_LINE_INCLUDE } from "./invoice-line-name";
import { isSoleBillingDraftIn } from "./invoice-partition";
import { handFeeIds } from "./resync-plan";
import { followingPlan, splitDraftPairs, type SplitReconcileDeps } from "./split-draft-reconcile";

/**
 * Which one invoice the pre-delivery reconcile rebuilds when there is no split: the open draft, else a sole issued
 * deposit mirror. `partial`: it is not the order's only billing draft, so it keeps its lines and fee. NULL: none.
 * The writer and the credit floor's plan both ask here (W-2635).
 */
export async function soleDraftTarget(db: any, orderId: string, openDraft: any) {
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
        include: { payments: true },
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
        DEPOSIT_MIRROR_STATUSES.includes(nonVoid[0].status)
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

/** W-2635: what the pre-delivery reconcile would write on each invoice it rebuilds, by its own branches. Reads only. */
export async function planOrderDraft(
  deps: SplitReconcileDeps & { findOpenOrderDraft(orderId: string, tx: any): Promise<any> },
  orderId: string,
  db: any,
  fullyBilled = false, // W-2667: the writer got `shortDraftIsPartial: false`, so hand-split drafts follow
): Promise<Array<{ invoiceId: string; projectedTotal: number }>> {
  let plan: { order: any; pairs: Array<{ draft: any; lines: any[] }> } | null =
    await splitDraftPairs(deps, orderId, db);
  if (!plan && fullyBilled) plan = await followingPlan(deps, orderId, db);
  if (!plan) {
    const target = await soleDraftTarget(db, orderId, await deps.findOpenOrderDraft(orderId, db));
    if (!target || target.partial) return []; // nothing is rebuilt
    const order = await db.order.findUnique({
      where: { id: orderId }, // discount-source: exempt (the writer's own read; its mode is read from this row)
      include: {
        lineItems: { where: { status: { not: "CANCELLED" } }, include: ORDER_LINE_INCLUDE },
      },
    });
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
    { preserveStatus: true, planOnly: true },
  );
  return rows.map((p) => ({ invoiceId: p.id, projectedTotal: p.total }));
}
