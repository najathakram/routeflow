/**
 * W-2783 (decision 2026-12-22): "Update from order" saved WITH an order edit first brings every OTHER live invoice of the
 * sale in line with the typed order; the sheet's draft and the order's back-sync then read those rows, and nothing
 * rewrites an invoice afterwards. The caller (`inEdit`) runs on the edit's transaction under the billing lock, for the dry
 * run and the save alike. The writer is the one rebuild (`rebuildSiblingDrafts`).
 *
 * - An invoice keeps billing the lines it bills, each at the typed price and never above the typed count: what is added
 *   goes on the sheet's draft, as its rows say. A line off the order leaves the invoice.
 * - Its discount, its fee (while the order's fee covers it), a hand-typed charge and an NSF fee stay.
 * - An invoice nothing changes on is not written: no revision, no new cent.
 */
import { orderLineTest, roundMoney } from "@routeflow/pricing";
import type { UpdateFromOrderOtherInvoice } from "@routeflow/types";
import { countLinesChanged } from "./invoice-audit";
import { stampOrderItemLinks } from "./invoice-line-relink";
import { ORDER_LINE_INCLUDE } from "./invoice-line-name";
import { attributeSiblings } from "./invoiced-qty-derive";
import { isNsfLine } from "./nsf-line";
import { readResyncInvoices } from "./resync-plan";
import type { SplitReconcileDeps } from "./split-draft-reconcile";
import { differsBeyond, orderAllocationToleranceCents } from "./stored-tax-state";
import { pairingLines, pairOf } from "./update-from-order.plan";
import { firstWrittenOff } from "./written-off-rule";

/** What one of the sale's other invoices would hold, before anything of it is written. */
export interface SiblingPlan {
  invoiceId: string;
  invoiceNumber: string;
  projectedTotal: number;
  lines: any[];
  /** It has a product line that no order line answers for, so nothing here can prove what it should bill. */
  unproven: boolean;
}

export interface RestatedSiblings {
  /** Every other live invoice, moved or not. */
  ids: ReadonlySet<string>;
  /** The rebuilt rows, as the edit's own restatement returns them (`restatedFrom` on an issued one). */
  rows: any[];
  changed: UpdateFromOrderOtherInvoice[];
}

const num = (v: unknown) => Number(v ?? 0);

/** Null: the sheet's draft is the sale's only invoice, or `refusalOf` refuses the update for what a sibling holds. */
export async function restateSiblings(
  tx: any,
  deps: Pick<SplitReconcileDeps, "rebuildSiblingDrafts">,
  s: { orderId: string; draftId: string; actor: string | null },
  /** Money received and credit, judged on the stored rows; throws to refuse. */
  judge?: (moving: SiblingPlan[]) => Promise<void>,
): Promise<RestatedSiblings | null> {
  const siblings = await readResyncInvoices(tx, s.orderId, s.draftId);
  if (!siblings.length || firstWrittenOff(siblings)) return null;
  const all = await tx.order.findUnique({
    where: { id: s.orderId },
    include: { lineItems: { include: ORDER_LINE_INCLUDE } },
  });
  const lineItems: any[] = all.lineItems.filter((l: any) => l.status !== "CANCELLED");
  if (attributeSiblings(siblings, lineItems).ambiguous) return null;

  const order = pairingLines(lineItems);
  const live = new Set(order.map((o) => o.id));
  const isOrderLine = orderLineTest(order);
  const countLeft = new Map(lineItems.map((l) => [l.id as string, num(l.qty)]));
  let feeLeft = num(all.shippingFee);
  const moving: Array<{ plan: SiblingPlan; write: () => Promise<any[]> }> = [];
  for (const inv of siblings) {
    const feeIds: string[] = [];
    let unproven = false;
    const goods: any[] = [];
    for (const it of inv.items) {
      if (isNsfLine(it)) continue;
      const { id } = pairOf(it, order, live);
      if (id && !it.orderItemId)
        await stampOrderItemLinks(tx, inv.id, [{ invoiceItemId: it.id, orderItemId: id }]);
      if (id || it.orderItemId) goods.push({ ...it, orderItemId: id ?? it.orderItemId });
      else {
        feeIds.push(it.id);
        unproven ||= isOrderLine(it);
      }
    }
    const { billed } = attributeSiblings([{ items: goods }], lineItems);
    for (const [id, qty] of billed) countLeft.set(id, Math.max(0, countLeft.get(id)! - qty));
    const shippingFee = Math.min(num(inv.shippingFee), feeLeft);
    feeLeft = roundMoney(feeLeft - shippingFee);
    const rebuild = (planOnly: boolean) =>
      deps.rebuildSiblingDrafts(
        { ...all, lineItems, shippingFee },
        [{ draft: inv, lines: lineItems.filter((l) => billed.has(l.id)), feeIds }],
        "order",
        tx,
        { preserveStatus: true, actor: s.actor, planOnly },
      );
    const [next] = await rebuild(true);
    // the share of the order's tax can sit a cent off for the same lines: that alone moves nothing
    const drift = orderAllocationToleranceCents(siblings.length + 1);
    if (
      !countLinesChanged(goods, next.lines) &&
      shippingFee === num(inv.shippingFee) &&
      !differsBeyond(next.total, inv.total, drift)
    )
      continue;
    moving.push({
      plan: {
        invoiceId: inv.id,
        invoiceNumber: inv.invoiceNumber,
        projectedTotal: next.total,
        lines: next.lines,
        unproven,
      },
      write: () => rebuild(false),
    });
  }
  await judge?.(moving.map((m) => m.plan));

  const rows: any[] = [];
  for (const m of moving) rows.push(...(await m.write()));
  // a line taken off is billed by no invoice now: left as it was, its count would read as unclean on the next rebuild
  await tx.orderItem.updateMany({
    where: { orderId: s.orderId, status: "CANCELLED", invoicedQty: { not: 0 } },
    data: { invoicedQty: 0 },
  });
  const was = new Map(siblings.map((i) => [i.id as string, num(i.total)]));
  return {
    ids: new Set(was.keys()),
    rows,
    changed: rows
      .map((r) => ({
        invoiceId: r.id,
        invoiceNumber: r.invoiceNumber,
        totalNow: was.get(r.id)!,
        newTotal: num(r.total),
      }))
      .filter((o) => o.newTotal !== o.totalNow),
  };
}
