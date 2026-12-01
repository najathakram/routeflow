import type { Prisma } from "@prisma/client";
import { heldAtBookedFloor, type HeldLine } from "../orders/delivered-stamp";
import {
  settleStockForEdit,
  STOCK_LINE_UNIT_SELECT,
  type OrderStockDeps,
  type StockLineUnits,
} from "../orders/order-stock";

/**
 * B1530: the invoice-to-order back-sync (`recomputeOrderFromInvoices`) rewrites a non-draft order's lines from its
 * invoices — raises a line's qty, adds a line for a product billed only on the invoice, cancels an orphan. Order stock
 * is settled at order time and re-settled ONLY by `settleStockForEdit` (the order edit's settle, behind the one
 * StockMovement writer `applyStockMovements`), so a back-sync that skipped it left on-hand overstated: a DRAFT invoice
 * on a delivered order raised 10 -> 12 held the order line at 12 and the SALE rows at -10.
 *
 * Here the back-sync settles like an order edit, in the recompute's own transaction:
 *  - held = the lines as they stood under the order lock, BEFORE the rewrite, at the edit's booked floor
 *    (`heldAtBookedFloor`, SA-1149 F1: the same `max(qty, delivered)` rule, so a cut below delivered credits nothing);
 *  - final = the order's active lines AFTER the rewrite (read back, so a created line carries its id and units);
 *  - the default "stable" identity: the back-sync updates lines in place and creates only new ones;
 *  - `allowOversell: true`: it runs after the invoice edit has committed (FINANCE / OPERATOR staff), so it records
 *    what was billed rather than refusing; a refusal belongs before the invoice write (IF-1S).
 *  - the SALE rows carry `EDIT`, the order edit's own marker (no new event kind for the D2 repair or the movement list).
 * A DRAFT order never booked stock, and a CANCELLED one gave its stock back at cancel (an uncancel re-books from its
 * lines), so neither settles here. Lock order: the caller already holds the order lock; the settle takes product locks
 * after it, the order edit's own order (L-340: products are not row-lock classes before Order).
 */
export async function settleBackSyncStock(
  db: Prisma.TransactionClient,
  deps: OrderStockDeps,
  order: { id: string; status: string },
  held: Array<HeldLine & StockLineUnits>,
): Promise<void> {
  if (order.status === "DRAFT" || order.status === "CANCELLED") return;
  const heldFloored = await heldAtBookedFloor(db, order.id, held);
  const finalActive = await db.orderItem.findMany({
    where: { orderId: order.id, status: { not: "CANCELLED" } },
    select: { id: true, productId: true, qty: true, ...STOCK_LINE_UNIT_SELECT },
  });
  await settleStockForEdit(
    deps,
    db,
    order,
    heldFloored,
    finalActive,
    undefined,
    { notes: "EDIT", performedById: null },
    { allowOversell: true },
  );
}
