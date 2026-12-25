import { MovementType } from "@prisma/client";
import { deliveredBasisByLine } from "../invoices/delivered-basis-by-line";
import { boxIntrosOf, introsAfter, packFactor } from "../products/pack-intro-undo";
import { cancelCount } from "./offline/reopen-target";
import { orderStockReference } from "./order-stock";
import { SYSTEM_MERGE_REVISION } from "./order-revisions";

/** A row only one of these writes opens an order's record; without one, its SALE rows are only later changes. */
const OPENS_A_RECORD = /^(CREATE$|PROMOTE$|UNCANCEL$|TEMPLATE:)/;
/** A full release closes the record before it: what it left off the shelf (kept goods) stays out. */
const CLOSES_A_RECORD = /^(CANCEL|DEMOTE|DELETE)$/;

/**
 * The products with goods delivered on the order (column, delivery rows, or the counter void's floor), true when a line
 * says some stayed out (over its quantity, or struck). Read under the Order lock, BEFORE any delivered count is written.
 */
export async function goodsOut(db: any, orderId: string, floor?: ReadonlyMap<string, number>) {
  const lines: Array<{
    id: string;
    productId: string;
    qty: unknown;
    deliveredQty: unknown;
    status: string;
  }> = await db.orderItem.findMany({
    where: { orderId, productId: { not: null } },
    select: { id: true, productId: true, qty: true, deliveredQty: true, status: true },
  });
  const { byLineId } = await deliveredBasisByLine(db, orderId);
  const delivered = new Map<string, boolean>();
  for (const l of lines) {
    const d = Math.max(Number(l.deliveredQty), byLineId.get(l.id) ?? 0, floor?.get(l.id) ?? 0);
    if (d > 0)
      delivered.set(
        l.productId,
        !!delivered.get(l.productId) || d > Number(l.qty) || l.status === "CANCELLED",
      );
  }
  return delivered;
}
export type GoodsOut = Awaited<ReturnType<typeof goodsOut>>;

/**
 * W-3008: the pieces each product's sale still holds off the shelf, from the order's own SALE rows (a later "these were
 * boxes" answer scales the rows before it). A product left out has no record that can be trusted whole, so the caller
 * keeps its own maths: no opening row, a merged order (the merged-away order's rows name an order that is gone), goods
 * already returned from it, goods that stayed out of an earlier release, or any delivered line on an order released
 * before. Read under the Order lock.
 */
export async function recordedTake(
  db: any,
  orderId: string,
  productIds: string[],
  /** Passed by the cancel only, read before its writes; the cancel's own audit row is already written by now. */
  out?: GoodsOut,
): Promise<Map<string, number>> {
  const taken = new Map<string, number>();
  const merged = await db.orderRevision.findFirst({
    where: { orderId, source: SYSTEM_MERGE_REVISION },
    select: { id: true },
  });
  if (merged) return taken;
  // A sale with goods already returned from it (an inline return names its source order): as before.
  const returned = await db.returnItem.findFirst({
    where: { sourceOrderId: orderId },
    select: { id: true },
  });
  if (returned) return taken;
  const rows: Array<{ productId: string; quantity: unknown; notes: string; createdAt: Date }> =
    await db.stockMovement.findMany({
      where: { reference: orderStockReference(orderId), type: MovementType.SALE },
      select: { productId: true, quantity: true, notes: true, createdAt: true },
    });
  // Strictly later than the last release: rows of one write can share a time.
  const closed = Math.max(
    0,
    ...rows.filter((r) => CLOSES_A_RECORD.test(r.notes)).map((r) => r.createdAt.getTime()),
  );
  const open = rows.filter((r) => r.createdAt.getTime() > closed);
  if (!open.some((r) => OPENS_A_RECORD.test(r.notes))) return taken;
  const delivered = out ?? (await goodsOut(db, orderId));
  const released = (await cancelCount(db, orderId)) > (out ? 1 : 0);
  for (const productId of productIds) {
    const stayed = delivered.get(productId);
    if (stayed || (stayed === false && (released || closed > 0))) continue;
    const own = rows.filter((r) => r.productId === productId);
    if (!own.some((r) => r.createdAt.getTime() > closed)) continue;
    const intros = await boxIntrosOf(db, productId);
    const off = (of: typeof own) =>
      of.reduce(
        (sum, r) => sum - Number(r.quantity) * packFactor(introsAfter(intros, r.createdAt)),
        0,
      );
    // An earlier release that did not give everything back left goods out.
    if (Math.abs(off(own.filter((r) => r.createdAt.getTime() <= closed))) > 0.001) continue;
    taken.set(productId, off(own.filter((r) => r.createdAt.getTime() > closed)));
  }
  return taken;
}
