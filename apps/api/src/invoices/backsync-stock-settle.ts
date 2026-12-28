import { OrderStatus, type Prisma } from "@prisma/client";
import { isPostDeliveryOrderStatus } from "../common/terminal-order-statuses";
import {
  markRaised,
  sameLines,
  stampDeliveredInFull,
  type HeldLine,
} from "../orders/delivered-stamp";
import { QTY_EPSILON } from "../orders/merge-idempotency";
import {
  settleStockForEdit,
  STOCK_LINE_UNIT_SELECT,
  type OrderStockDeps,
  type StockLineUnits,
} from "../orders/order-stock";
import { deliveredBasisByLine } from "./delivered-basis-by-line";

/**
 * B1530: the invoice-to-order back-sync (`recomputeOrderFromInvoices`) rewrites a non-draft order's lines from its
 * invoices — raises a line's qty, adds a line for a product billed only on the invoice, cancels an orphan. Order stock
 * is settled at order time and re-settled ONLY by `settleStockForEdit` (the order edit's settle, behind the one
 * StockMovement writer `applyStockMovements`), so a back-sync that skipped it left on-hand overstated: a DRAFT invoice
 * on a delivered order raised 10 -> 12 held the order line at 12 and the SALE rows at -10.
 *
 * Here the back-sync settles like an order edit, in the recompute's own transaction:
 *  - held = the lines as they stood under the order lock, BEFORE the rewrite. After delivery
 *    (`isPostDeliveryOrderStatus`: DELIVERED, REFUSED) each held line books at least its qty (`deliveredQty` floored at
 *    `qty`), so through the settle's `max(qty, delivered)` rule no line books less than before: a cut, an orphan cancel
 *    or an unchanged save writes no row, and a raise or a new line still books its growth. R-612 SA pick (a), IF-1S
 *    decision record sections 13 / 13a: goods that left come back to the shelf only through a Return or an explicit
 *    "came back" correction, never as a side effect of saving a draft (a route stop closed short or refused used to be
 *    credited here AND by its Return). The floor is the back-sync's own; the order edit keeps `heldAtBookedFloor`.
 *    PARTIALLY_DELIVERED is an active order (it can go back out), so its undelivered remainder is still in the house and
 *    a cut credits it; so does a cut before delivery.
 *  - final = the order's active lines AFTER the rewrite (read back, so a created line carries its id and units);
 *  - the default "stable" identity: the back-sync updates lines in place and creates only new ones;
 *  - `allowOversell: true`: it runs after the invoice edit has committed (FINANCE / OPERATOR staff), so it records
 *    what was billed rather than refusing; a refusal belongs before the invoice write (IF-1S).
 *  - the SALE rows carry `EDIT`, the order edit's own marker (no new event kind for the D2 repair or the movement list),
 *    and the invoice editor as their actor (`performedById`, null when the recompute has none);
 *  - then the order edit's delivered stamp (R-611, B692; `updateOrderItems` stamps after its settle the same way): on an
 *    office-DELIVERED order with no evidence row, a raised or added line books what left as delivered, so a later cut
 *    after a demotion can't credit pieces the customer holds;
 *  - W-3234 S1, invoice-led switch on: a line raised here keeps its count before the raise in a marker row (`RAISED_ON_INVOICE_NOTE`): the raised
 *    part is billed by Update from order. Typing on an invoice is no delivery, so nothing else reads it. Lowered on the invoice,
 *    the goods stay off the shelf, as above: they come back through a Return, which would count them a second time. Lowered on
 *    the invoice of an order billed in part, they do come back.
 * A DRAFT order never booked stock, and a CANCELLED one gave its stock back at cancel (an uncancel re-books from its
 * lines), so neither settles here. Lock order: the caller already holds the order lock; the settle takes product locks
 * after it, the order edit's own order (L-340: products are not row-lock classes before Order).
 */
export async function settleBackSyncStock(
  db: Prisma.TransactionClient,
  deps: OrderStockDeps,
  order: { id: string; status: string },
  held: Array<HeldLine & StockLineUnits & { createdAt: Date }>,
  actorId: string | null = null,
  /** `partly`: the order is billed short, so only a line typed on the invoice is stamped. `led`: the switch; off = no marker. */
  { partly = false, led = false } = {},
): Promise<void> {
  if (order.status === OrderStatus.DRAFT || order.status === OrderStatus.CANCELLED) return;
  const heldFloored = isPostDeliveryOrderStatus(order.status)
    ? held.map((h) =>
        h.status === "CANCELLED"
          ? h
          : { ...h, deliveredQty: Math.max(Number(h.deliveredQty ?? 0), Number(h.qty)) },
      )
    : held;
  const finalActive = await db.orderItem.findMany({
    where: { orderId: order.id, status: { not: "CANCELLED" } },
    select: { id: true, productId: true, qty: true, ...STOCK_LINE_UNIT_SELECT },
  });
  const from =
    (partly && (await deliveredBasisByLine(db, order.id)).raisedFrom) || new Map<string, number>();
  const putBack = new Map<string, number>(
    sameLines(heldFloored, finalActive)
      .filter(({ h, l }) => from.has(h.id) && Number(l.qty) < Number(h.qty) - QTY_EPSILON)
      .map(({ h, l }) => [h.id, Math.max(from.get(h.id)!, Number(l.qty))]),
  );
  await settleStockForEdit(
    deps,
    db,
    order,
    heldFloored,
    finalActive,
    undefined,
    { notes: "EDIT", performedById: actorId },
    { allowOversell: true, correctedDelivered: putBack },
  );
  for (const [id, deliveredQty] of putBack)
    await db.orderItem.updateMany({
      where: { id, deliveredQty: { gt: deliveredQty } },
      data: { deliveredQty },
    });
  if (led && order.status === OrderStatus.DELIVERED) {
    const { raisedFrom } = await deliveredBasisByLine(db, order.id);
    const pairs = sameLines(heldFloored, finalActive);
    await markRaised(db, order.id, deps.tenantId, pairs, raisedFrom);
  }
  const others = new Map(partly ? held.map((h) => [h.id, 0]) : []);
  await stampDeliveredInFull(db, order.id, "typed", held, others); // DELIVERED only, evidence-safe, never lowers
}
