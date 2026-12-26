import { toPieces } from "@routeflow/pricing"; // discount-source: exempt (order back-sync; reads no mode)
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
 * Read under the recompute's order lock, in its transaction.
 */
export async function takenOffLinesToRevive(
  db: any,
  orderId: string,
  orderLines: any[],
  byTarget: ReadonlyMap<string, OrderBacksyncAgg>,
): Promise<Map<string, any>> {
  const revive = new Map<string, any>();
  let booked: Map<string, number> | undefined;
  for (const [key, agg] of byTarget) {
    const productId = agg.productId;
    if (agg.line || !productId) continue;
    if ([...byTarget.values()].filter((a) => a.productId === productId).length !== 1) continue;
    const mine = orderLines.filter((l) => l.productId === productId);
    if (mine.length !== 1 || mine[0].status !== "CANCELLED") continue; // no live line, one cancelled
    const line = mine[0];
    const delivered = Number(line.deliveredQty ?? 0);
    if (Number(line.qty) !== 0 || !(delivered > 0)) continue;
    if ((line.unitLabel ?? null) !== (agg.sample.unitLabel ?? null)) continue;
    if ([...agg.packs].some((pack) => pack !== Number(line.unitsPerBox ?? 0))) continue;
    if (snapshotKeyOf(line) !== snapshotKeyOf(agg.sample)) continue;
    if ((await db.deliveryMutation.count({ where: { orderItemId: line.id } })) > 0) continue;
    booked ??= await bookedOutByProduct(db, orderId);
    const product = await db.product.findUnique({
      where: { id: productId },
      select: { unitsPerBox: true },
    });
    const left = toPieces(orderLineShape(undefined, agg), delivered, product?.unitsPerBox);
    if (booked.get(productId) !== left) continue;
    revive.set(key, line);
  }
  return revive;
}
