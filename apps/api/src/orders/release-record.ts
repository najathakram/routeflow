import { MovementType } from "@prisma/client";
import { boxIntrosOf, introsAfter, packFactor } from "../products/pack-intro-undo";
import { orderStockReference } from "./order-stock";
import { SYSTEM_MERGE_REVISION } from "./order-revisions";

/** A row only one of these writes opens an order's record; without one, its SALE rows are only later changes. */
const OPENS_A_RECORD = /^(CREATE$|PROMOTE$|UNCANCEL$|TEMPLATE:)/;
/** A full release closes the record before it: what it left off the shelf (kept goods) stays out. */
const CLOSES_A_RECORD = /^(CANCEL|DEMOTE|DELETE)$/;

/**
 * W-3008: the pieces each product's sale still holds off the shelf, from the order's own SALE rows (a later "these were
 * boxes" answer scales the rows before it). A product left out has no record that can be trusted whole, so the caller
 * keeps its own maths: no opening row, a merged order (the merged-away order's rows name an order that is gone), goods
 * already returned from it, or a delivered line the record cannot account for (struck, or older than the last release). Read under the Order lock.
 */
export async function recordedTake(
  db: any,
  orderId: string,
  productIds: string[],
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
  const struck: Array<{ productId: string | null }> = await db.orderItem.findMany({
    // After a release the newer record holds none of the delivered goods, so any delivered line rules it out.
    where: { orderId, deliveredQty: { gt: 0 }, ...(closed ? {} : { status: "CANCELLED" }) },
    select: { productId: true },
  });
  const gone = new Set(struck.map((l) => l.productId));
  for (const productId of productIds) {
    const own = open.filter((r) => r.productId === productId);
    if (own.length === 0 || gone.has(productId)) continue;
    const intros = await boxIntrosOf(db, productId);
    taken.set(
      productId,
      own.reduce(
        (sum, r) => sum - Number(r.quantity) * packFactor(introsAfter(intros, r.createdAt)),
        0,
      ),
    );
  }
  return taken;
}
