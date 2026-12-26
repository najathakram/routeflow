import { round3, toPieces } from "@routeflow/pricing"; // discount-source: exempt (order back-sync; reads no mode)
import { loadLiveUnitsPerBoxByProduct } from "../orders/live-pack-map";
import { bookedOutByProduct } from "../returns/returns-pieces.util";
import { snapshotKeyOf, type OrderBacksyncAgg } from "./order-backsync-aggregate";
import { orderLineShape } from "./order-backsync-lines";

/** The columns a new back-sync line gets and the line rewrite never touches: a brought-back line takes them too. */
export const revivedLineColumns = (sample: any, position: number) => ({
  name: null,
  priceType: "STANDARD" as const,
  originalPrice: null,
  overrideReason: null,
  overriddenBy: null,
  notes: null,
  unitLabel: null, // the billed label, when there is one, is written over this
  taxRate: null,
  compositionMode: null,
  recipeId: null,
  recipeVersion: null,
  baseLabel: null,
  packLabel: null,
  authorChannel: "STAFF",
  position,
  restrictionOverrideReason: sample?.restrictionOverrideReason ?? null,
  restrictionOverrideBy: sample?.restrictionOverrideBy ?? null,
  restrictionOverrideAt: sample?.restrictionOverrideAt ?? null,
  restrictionOverrideRuleIds: sample?.restrictionOverrideRuleIds ?? [],
});

/**
 * W-3158: a line taken off the draft after its goods left stays CANCELLED with its delivered count, and the stock
 * rows keep those goods booked out. Adding the product again must bring that line back, never book a second line.
 * Returns, per new target of the back-sync, the line to bring back; anything unclear gets none (a new line, as before).
 * Unclear includes every order where a new line would not be marked delivered (`stampDeliveredInFull`: not DELIVERED, or
 * on a route stop; the revived count would lock it on the order page) and any return of the product on the order, in
 * whatever state: SALE rows do not say what came back.
 * Read under the recompute's order lock, in its transaction.
 */
export async function takenOffLinesToRevive(
  db: any,
  order: { id: string; status: string; routeRunStopId?: string | null; lineItems: any[] },
  byTarget: ReadonlyMap<string, OrderBacksyncAgg>,
): Promise<Map<string, any>> {
  const revive = new Map<string, any>();
  if (order.status !== "DELIVERED" || order.routeRunStopId) return revive;
  const orderId = order.id;
  let booked: Map<string, number> | undefined;
  for (const [key, agg] of byTarget) {
    const productId = agg.productId as string; // a target with no line always has a product
    if (agg.line) continue;
    if ([...byTarget.values()].filter((a) => a.productId === productId).length !== 1) continue;
    const mine = order.lineItems.filter((l) => l.productId === productId);
    if (mine.length !== 1 || mine[0].status !== "CANCELLED") continue; // no live line, one cancelled
    const line = mine[0];
    const delivered = Number(line.deliveredQty ?? 0);
    if (Number(line.qty) !== 0 || !(delivered > 0)) continue;
    if (round3(agg.qty) < delivered) continue; // fewer back than were delivered: a new line, as without this rule
    if ((line.unitLabel ?? null) !== (agg.sample.unitLabel ?? null)) continue;
    if ([...agg.packs].some((pack) => pack !== Number(line.unitsPerBox ?? 0))) continue;
    if (snapshotKeyOf(line) !== snapshotKeyOf(agg.sample)) continue;
    if ((await db.deliveryMutation.count({ where: { orderItemId: line.id } })) > 0) continue;
    // Either link: the order the return is on, or (inline) the order the goods were sold on.
    const returned = await db.returnItem.count({
      where: { productId, OR: [{ return: { orderId } }, { sourceOrderId: orderId }] },
    });
    if (returned > 0) continue;
    booked ??= await bookedOutByProduct(db, orderId);
    const live = await loadLiveUnitsPerBoxByProduct(db, [productId]);
    const left = toPieces(orderLineShape(undefined, agg), delivered, live.get(productId));
    if (round3(booked.get(productId) ?? 0) !== left) continue;
    revive.set(key, line);
  }
  return revive;
}
