import { prorateLineSubtotal } from "@routeflow/pricing";
import { AUDIT_ACTIONS } from "../audit/audit-actions.constant";
import { discountModeOf } from "../common/discount-tax-mode";
import { isPostDeliveryOrderStatus } from "../common/terminal-order-statuses";
import * as evidence from "../invoices/delivered-basis-by-line";
import { isCleanDraftPartition, isOpenOrderDraft } from "../invoices/invoice-partition";
import { orderDerivedTaxRate } from "../invoices/manual-invoice-context";
import { orderLineShape, wholeLineMoney } from "../invoices/order-backsync-lines";
import { deliveryKeptRows } from "../invoices/resync-plan";
import { rescaleBogoFreeUnits } from "./buyer-merge-pricing";
import { LINE_DISCOUNT_INCLUDE } from "./line-discounts";
import { QTY_EPSILON } from "./merge-idempotency";
import { appendReopenRevisionInTx } from "./order-revisions";
import { customerIsTaxExempt, orderTotalsOf, taxedGoods } from "./order-totals";
import { recomputeLineCategoryTaxes } from "./recompute-line-category-taxes";

/**
 * W-2900: an order follows its invoice, so a save after a short visit takes what did not come off the order. What was ordered
 * is written down here and comes back when the order can be delivered again. One `AuditLog` row per change, read and written
 * under the Order row lock; the highest `n` counts. A line's counts are in force until more of it comes than was `seen`.
 */
type Kept = { id: string; seen: number; used: boolean; qty: number };
/** `taxRate`: the order's own, for when nothing is left on it to read the rate from. */
type Written = { n: number; taxRate: number; lines: Kept[] };
type Basis = evidence.DeliveredBasis;

const less = (a: unknown, b: unknown) => Number(a ?? 0) < Number(b ?? 0) - QTY_EPSILON;
const came = (l: { id: string }, basis: Basis) => basis.byLineId.get(l.id) ?? Infinity;
const inForce = (k: Kept | undefined, basis: Basis) => !!k && !less(k.seen, came(k, basis));
const isDue = (l: any, basis: Basis) => l.status !== "CANCELLED" && less(came(l, basis), l.qty);
const countsOf = ({ qty, boxes, pieces, unitsPerBox, unitLabel, promoFreeUnits }: any) => ({
  ...{ qty: Number(qty), boxes, pieces, unitsPerBox, unitLabel, promoFreeUnits },
});
const linesOf = (tx: any, orderId: string): Promise<any[]> =>
  tx.orderItem.findMany({ where: { orderId }, include: LINE_DISCOUNT_INCLUDE });
const onOtherLine = ({ id, productId }: any, lines: any[]) =>
  lines.some(
    (o) => productId && o.productId === productId && o.id !== id && o.status !== "CANCELLED",
  );

const { ORDER_COUNTS_KEPT: action } = AUDIT_ACTIONS;
const rowOf = (entityId: string) => ({ entityType: "Order", entityId, action });
async function newest(tx: any, orderId: string): Promise<Written> {
  const rows: any[] = await tx.auditLog.findMany({ where: rowOf(orderId), select: { meta: true } });
  return rows.reduce((a, { meta }) => (a.n > meta.n ? a : meta), { n: 0, taxRate: 0, lines: [] });
}
async function write(tx: any, orderId: string, now: Written) {
  await tx.auditLog.create({ data: { ...rowOf(orderId), meta: { ...now, n: now.n + 1 } } });
}

/** `raisedFrom`: the count before a raise on the invoice; it moves with its line, so what was raised stays what it was. */
async function setLine(tx: any, line: any, raisedFrom: number | undefined) {
  const { id, subtotal, lineDiscount, categoryTaxAmount, status } = line;
  const data = { ...countsOf(line), subtotal, lineDiscount, categoryTaxAmount, status };
  await tx.orderItem.update({ where: { id }, data });
  const where = { orderItemId: id, note: evidence.RAISED_ON_INVOICE_NOTE };
  if (raisedFrom) await tx.deliveryMutation.updateMany({ where, data: { qty: raisedFrom } });
}

/**
 * The lines as their invoice left them: one in force stands at what is billed of it, and is off when nothing is. Its amount is
 * what a bill of that part takes; the back-sync then writes the bill's own over it. `save`: written down too.
 */
export async function asLeft(tx: any, order: any, lines: any[], basis: Basis, save = false) {
  const short = (l: any) =>
    isDue(l, basis) && less(l.invoicedQty, l.qty) && !less(l.invoicedQty, came(l, basis));
  if (!lines.some(short)) return lines;
  const { lines: rows } = await newest(tx, order.id);
  // put back and not changed since: a count set on the order page is the order's own
  const stands = (l: any) =>
    rows.some((k) => k.id === l.id && k.used && inForce(k, basis) && Number(l.qty) === k.qty);
  const left = lines.map((l) => {
    const qty = Number(l.invoicedQty);
    if (!short(l) || !stands(l)) return l;
    if (!qty) return { ...l, qty, boxes: null, pieces: null, subtotal: 0, status: "CANCELLED" };
    const shape = orderLineShape(l, { qty, sample: l, n: 2 });
    const free = Number(l.promoFreeUnits ?? 0);
    const units = { oldUnits: Number(l.boxes ?? l.qty), newUnits: shape.boxes ?? qty };
    const line = { productId: null, category: null, unitPrice: Number(l.unitPrice) };
    const promoFreeUnits =
      rescaleBogoFreeUnits({ ...line, ...units, promos: [], storedFreeUnits: free }) || null;
    const pack = l.boxes != null ? Number(l.unitsPerBox ?? 0) : 1;
    const subtotal = prorateLineSubtotal(Number(l.subtotal), qty, Number(l.qty), free, pack);
    return { ...l, ...shape, promoFreeUnits, subtotal, lineDiscount: null }; // a part records none
  });
  if (!save) return left;
  const moved = left.filter((l, i) => l !== lines[i]);
  const isTaxExempt = await customerIsTaxExempt(tx, order.customerId);
  await recomputeLineCategoryTaxes(tx, moved, undefined, isTaxExempt);
  for (const l of moved) {
    const from = basis.raisedFrom?.get(l.id);
    await setLine(tx, l, from && from - Number(lines.find((x) => x.id === l.id).qty) + l.qty);
  }
  return left;
}

/** Would a visit bill what comes `back`? Asked as its rebuild asks, of the lines as they will be: a draft it leaves alone would not. */
async function visitBills(tx: any, orderId: string, lines: any[], back: any[]) {
  const all: any[] = await tx.invoice.findMany({ where: { orderId }, include: { items: true } });
  const invoices = all.filter((inv) => inv.status !== "VOID");
  const then = lines.map((l) => (back.some((b) => b.line === l) ? { ...l, status: "PENDING" } : l));
  const db = { invoiceItem: tx.invoiceItem, orderItem: { findMany: async () => then } };
  const { orderRows } = await deliveryKeptRows(db, orderId, invoices);
  return (!invoices.length || invoices.some(isOpenOrderDraft)) && isCleanDraftPartition(orderRows);
}

/** Lines back at the counts of `to`, each at its present price, and the order's money with them. `look`: only the money. */
async function putBack(tx: any, order: any, lines: any[], back: any[], now: Written, look = false) {
  const isTaxExempt = await customerIsTaxExempt(tx, order.customerId);
  for (const { line, to, was } of back) {
    const lineDiscount = was.lineDiscount ?? line.lineDiscount;
    const money = wholeLineMoney({ ...was, ...countsOf(to), lineDiscount }, line);
    Object.assign(line, countsOf(to), money, { status: "PENDING" });
  }
  const moved = back.map((b) => b.line);
  await recomputeLineCategoryTaxes(tx, moved, undefined, isTaxExempt, look);
  const live = lines.filter((l) => l.status !== "CANCELLED");
  const discount = Number(order.discountAmount ?? 0);
  const shipping = Number(order.shippingFee ?? 0);
  const opts = { shipping, isTaxExempt, discountBase: discountModeOf(order) };
  const t = orderTotalsOf(live, { ...opts, discount, taxRate: rateOf(order, now) });
  const { subtotal, regularTax: tax, total } = t;
  if (look) return { subtotal, tax, total };
  for (const { line, from } of back) await setLine(tx, line, from);
  await tx.order.update({ where: { id: order.id }, data: { subtotal, tax, total } });
  return { subtotal, tax, total };
}
/** The rate the order's own figures state; with no goods left on it, the one they stated last. */
const rateOf = (order: any, last: Written) => {
  const from = taxedGoods(order) > 0 ? order : { statedTaxRate: last.taxRate };
  return orderDerivedTaxRate(from, false, discountModeOf(order));
};

/**
 * After a save, before its stock is settled: what it took off a closed order's lines is written down, on an open order it is
 * put back. `held`: the lines before `asLeft` moved them; `basis`: what had come. Returns the order's money if that moved.
 */
export async function keepCounts(tx: any, order: any, held: any[], basis: Basis, gated = false) {
  const due = held.filter((h) => isDue(h, basis));
  if (!due.length) return undefined;
  const lines = await linesOf(tx, order.id);
  const last = await newest(tx, order.id);
  const kept = new Map(last.lines.map((k) => [k.id, k]));
  // a visit never bills more on a sent invoice, so no count is written down for one
  const draft = order.invoices.some((i: any) => i.status === "DRAFT");
  const closed = isPostDeliveryOrderStatus(order.status);
  const back: any[] = [];
  for (const was of due) {
    const line = lines.find((l) => l.id === was.id);
    if (!line || !less(line.qty, was.qty) || !(draft || kept.has(was.id))) continue;
    if (!closed && less(line.invoicedQty, was.invoicedQty)) kept.delete(was.id);
    else if (less(line.invoicedQty, came(was, basis))) continue;
    else if (closed && inForce(kept.get(was.id), basis) && !less(was.invoicedQty, was.qty))
      continue;
    else if (closed || !onOtherLine(line, lines)) {
      kept.set(was.id, { id: was.id, ...countsOf(was), seen: came(was, basis), used: !closed });
      if (!closed) back.push({ line, to: was, was, from: basis.raisedFrom?.get(was.id) });
    }
  }
  if (back.length && !(await visitBills(tx, order.id, lines, back)))
    for (const { line } of back.splice(0)) kept.delete(line.id);
  const now = { ...last, taxRate: rateOf(order, last), lines: [...kept.values()] };
  if (JSON.stringify(now.lines) !== JSON.stringify(last.lines)) await write(tx, order.id, now);
  const left = gated && order.lineItems.some((l: any, i: number) => less(l.qty, held[i].qty));
  return back.length || left ? putBack(tx, order, lines, back, now) : undefined;
}

/** A closed order opens: what was ordered stands again. Returns the order's new money if it moved. `look`: nothing is written. */
export async function putBackOrdered(tx: any, orderId: string, look = false) {
  const last = await newest(tx, orderId);
  if (last.lines.every((k) => k.used)) return undefined;
  const basis = await evidence.deliveredBasisByLine(tx, orderId);
  const order = await tx.order.findUnique({ where: { id: orderId } });
  const lines = await linesOf(tx, orderId);
  const back = lines.flatMap((line) => {
    const to = last.lines.find((k) => k.id === line.id && !k.used);
    if (!to || !inForce(to, basis) || !less(line.qty, to.qty)) return [];
    if (less(line.invoicedQty, came(line, basis)) || onOtherLine(line, lines)) return [];
    const from = basis.raisedFrom?.get(line.id);
    const was = { ...line, unitPrice: undefined }; // its money is that of fewer
    return [{ line, to, was, from: from && from + to.qty - Number(line.qty) }];
  });
  const used = last.lines.map((k) => ({ ...k, used: true }));
  if (!look) await write(tx, orderId, { ...last, lines: used });
  if (!back.length || !(await visitBills(tx, orderId, lines, back))) return undefined;
  const money = await putBack(tx, order, lines, back, last, look);
  if (!look) await appendReopenRevisionInTx(tx, order.tenantId, orderId);
  return money;
}

/** An undone visit: a line of which less has come now than when its counts were written down is as before it: they end. */
export async function dropUndone(tx: any, orderId: string) {
  const last = await newest(tx, orderId);
  if (!last.lines.length) return;
  const { byLineId } = await evidence.deliveredBasisByLine(tx, orderId);
  const lines = last.lines.filter((k) => byLineId.has(k.id) && !less(byLineId.get(k.id), k.seen));
  if (lines.length < last.lines.length) await write(tx, orderId, { ...last, lines });
}
