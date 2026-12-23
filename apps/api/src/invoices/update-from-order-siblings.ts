/**
 * W-2783 (decision 2026-12-22): "Update from order" saved WITH an order edit first brings every OTHER live invoice of the
 * sale in line with the typed order; the sheet's draft and the order's back-sync then read those rows, and nothing
 * rewrites an invoice afterwards. The caller (`inEdit`) runs on the edit's transaction under the billing lock, for the dry
 * run and the save alike. The writer is the one rebuild (`rebuildSiblingDrafts`).
 *
 * - An invoice keeps billing the lines it bills, each at the typed price and never above the typed count: what is added
 *   goes on the sheet's draft, as its rows say. A line off the order leaves the invoice.
 * - A line whose price, count and unit this edit leaves alone keeps its rows as stored: an adjusted price, a split's cent.
 * - Its discount, its fee (while the order's fee covers it), a hand-typed charge and an NSF fee stay.
 * - An invoice nothing changes on is not written: no revision, no new cent.
 * - One that can't follow (a product line nothing can place, money received or a credit memo above its new total, a filed
 *   month) stays as it is and never stops the save (owner 2026-12-22: no new restrictions). The back-sync reads it as
 *   it reads any invoice; the sheet and the save's answer name it with its number and total.
 */
import { HttpException } from "@nestjs/common";
import { orderLineTest, roundMoney, samePack } from "@routeflow/pricing";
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
  projectedTotal: number;
  lines: any[];
}

export interface RestatedSiblings {
  /** Every other live invoice, moved or not. */
  ids: ReadonlySet<string>;
  /** The rebuilt rows, as the edit's own restatement returns them (`restatedFrom` on an issued one). */
  rows: any[];
  /** What the sheet names: every invoice whose total changes, and every one that can't follow. */
  others: UpdateFromOrderOtherInvoice[];
}

const num = (v: unknown) => Number(v ?? 0);

/** An order line this edit left alone: same price, count and unit as before it. */
const untouched = (was: any, now: any) =>
  !!was &&
  !!now &&
  num(was.unitPrice) === num(now.unitPrice) &&
  num(was.qty) === num(now.qty) &&
  num(was.promoFreeUnits) === num(now.promoFreeUnits) &&
  (was.unitLabel ?? null) === (now.unitLabel ?? null) &&
  (was.boxes == null) === (now.boxes == null) &&
  samePack(was.unitsPerBox, now.unitsPerBox);

/** A rule's refusal is an answer here: this invoice can't take the change. Any other error (a lock, a timeout) goes on up. */
const unlessRefused = async <T>(fn: () => Promise<T>): Promise<T | null> => {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof HttpException) return null;
    throw e;
  }
};

/** Null: the sheet's draft is the sale's only invoice, or `refusalOf` refuses the update for what a sibling holds. */
export async function restateSiblings(
  tx: any,
  deps: Pick<SplitReconcileDeps, "rebuildSiblingDrafts">,
  s: { orderId: string; draftId: string; actor: string | null },
  edit: {
    /** The order's lines before this edit wrote. */
    held: ReadonlyArray<any>;
    /** Money received and credit, judged on the stored rows; throws when the invoice can't take these figures. */
    judge: (plan: SiblingPlan) => Promise<void>;
  },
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
  const heldLive = edit.held.filter((l) => l.status !== "CANCELLED");
  const before = pairingLines(heldLive);
  const beforeIds = new Set(before.map((o) => o.id));
  const storedRows: any[] = await tx.invoiceItem.findMany({
    where: { invoiceId: { in: siblings.map((i) => i.id) } },
  });
  const typed = new Map(lineItems.map((l) => [l.id as string, num(l.qty)]));
  const countLeft = new Map(typed);
  let feeLeft = num(all.shippingFee);
  const moving: Array<{ id: string; write: () => Promise<any[]> }> = [];
  const left: string[] = [];
  for (const inv of siblings) {
    const feeIds: string[] = [];
    let unproven = false; // a product line that no order line answers for: nothing can prove what the invoice should bill
    const goods = new Map<string, { orderItemId: string; qty: number; subtotal: number }>();
    const stored = new Map<string, any[]>(); // the rows of its untouched lines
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
        const was = pairOf(it, before, beforeIds).id; // a full-list save wrote the lines new: same pairing rule
        if (
          untouched(
            heldLive.find((l) => l.id === was),
            lineItems.find((l) => l.id === id),
          )
        ) {
          // without its own keys: a row whose levy changes (the customer is exempt now) is created again
          const { id: _id, invoiceId: _of, ...row } = storedRows.find((r) => r.id === it.id);
          const [qty, unitPrice, subtotal, categoryTaxAmount] = [
            num(row.qty),
            num(row.unitPrice),
            num(row.subtotal),
            num(row.categoryTaxAmount),
          ];
          stored.set(orderItemId, [
            ...(stored.get(orderItemId) ?? []),
            { ...row, orderItemId, qty, unitPrice, subtotal, categoryTaxAmount },
          ]);
        }
      } else {
        feeIds.push(it.id);
        unproven ||= isOrderLine(it);
      }
    }
    const held = new Map<string, number>();
    const prior = new Map<string, number>();
    for (const [id, { qty }] of goods) {
      const free = countLeft.get(id);
      if (free === undefined) continue; // off the order
      const bill = stored.has(id) ? qty : Math.min(qty, free);
      held.set(id, bill);
      prior.set(id, typed.get(id)! - free);
      countLeft.set(id, free - bill);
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
        { preserveStatus: true, actor: s.actor, planOnly, held, prior, stored, tax },
      );
    const answer = await unlessRefused(async () => {
      let [next] = await rebuild(true);
      const typedOnly = (ls: any[]) => ls.filter((l) => !stored.has(l.orderItemId));
      if (!countLinesChanged(typedOnly([...goods.values()]), typedOnly(next.lines))) {
        if (shippingFee === num(inv.shippingFee)) return "SAME";
        tax = "STORED"; // same goods: only the fee moves
        [next] = await rebuild(true);
      }
      if (unproven) return null;
      await edit.judge({ invoiceId: inv.id, projectedTotal: next.total, lines: next.lines });
      return "MOVES";
    });
    if (answer === "SAME") continue;
    if (answer) moving.push({ id: inv.id, write: () => rebuild(false) });
    else left.push(inv.id);
  }

  const rows: any[] = [];
  for (const m of moving) {
    await tx.$executeRaw`SAVEPOINT update_from_order_sibling`; // a writer may refuse too: the ledger, in a filed month
    const written = await unlessRefused(m.write);
    if (written) rows.push(...written);
    else {
      await tx.$executeRaw`ROLLBACK TO SAVEPOINT update_from_order_sibling`;
      left.push(m.id);
    }
    await tx.$executeRaw`RELEASE SAVEPOINT update_from_order_sibling`;
  }
  // a line taken off that no invoice bills now: left as it was, its count would read as unclean on the next rebuild
  const stillBilled = siblings
    .filter((i) => left.includes(i.id))
    .flatMap((i) => i.items.map((it: any) => it.orderItemId).filter(Boolean));
  await tx.orderItem.updateMany({
    where: {
      orderId: s.orderId,
      status: "CANCELLED",
      invoicedQty: { not: 0 },
      id: { notIn: stillBilled },
    },
    data: { invoicedQty: 0 },
  });
  const now = new Map(rows.map((r) => [r.id as string, num(r.total)]));
  return {
    ids: new Set(siblings.map((i) => i.id as string)),
    rows,
    others: siblings
      .map((i) => ({
        invoiceId: i.id,
        invoiceNumber: i.invoiceNumber,
        totalNow: num(i.total),
        newTotal: now.get(i.id) ?? num(i.total),
        ...(left.includes(i.id) ? { staysAsIs: true as const } : {}),
      }))
      .filter((o) => o.staysAsIs || o.newTotal !== o.totalNow),
  };
}
