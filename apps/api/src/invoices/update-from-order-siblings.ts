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
  const typed = new Map(lineItems.map((l) => [l.id as string, num(l.qty)]));
  const countLeft = new Map(typed);
  let feeLeft = num(all.shippingFee);
  const moving: Array<{ plan: SiblingPlan; write: () => Promise<any[]> }> = [];
  for (const inv of siblings) {
    const feeIds: string[] = [];
    let unproven = false;
    const goods = new Map<string, { orderItemId: string; qty: number; subtotal: number }>();
    for (const it of inv.items) {
      if (isNsfLine(it)) continue;
      const { id } = pairOf(it, order, live);
      if (id && !it.orderItemId)
        await stampOrderItemLinks(tx, inv.id, [{ invoiceItemId: it.id, orderItemId: id }]);
      const orderItemId = id ?? it.orderItemId;
      if (orderItemId) {
        const g = goods.get(orderItemId);
        goods.set(orderItemId, {
          orderItemId,
          qty: num(g?.qty) + num(it.qty),
          subtotal: num(g?.subtotal) + num(it.subtotal),
        });
      } else {
        feeIds.push(it.id);
        unproven ||= isOrderLine(it);
      }
    }
    const held = new Map<string, number>();
    const prior = new Map<string, number>();
    for (const [id, { qty }] of goods) {
      const left = countLeft.get(id);
      if (left === undefined) continue; // off the order
      const bill = Math.min(qty, left);
      held.set(id, bill);
      prior.set(id, typed.get(id)! - left);
      countLeft.set(id, left - bill);
    }
    const shippingFee = Math.min(num(inv.shippingFee), feeLeft);
    feeLeft = roundMoney(feeLeft - shippingFee);
    let tax: "OWN_LINES" | "STORED" = "OWN_LINES"; // as the sheet's draft is taxed, so together they are the order's tax
    const rebuild = (planOnly: boolean) =>
      deps.rebuildSiblingDrafts(
        { ...all, lineItems, shippingFee },
        [{ draft: inv, lines: lineItems.filter((l) => held.has(l.id)), feeIds }],
        "order",
        tx,
        { preserveStatus: true, actor: s.actor, planOnly, held, prior, tax },
      );
    let [next] = await rebuild(true);
    if (!countLinesChanged([...goods.values()], next.lines)) {
      if (shippingFee === num(inv.shippingFee)) continue;
      tax = "STORED"; // same goods: only the fee moves
      [next] = await rebuild(true);
    }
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
