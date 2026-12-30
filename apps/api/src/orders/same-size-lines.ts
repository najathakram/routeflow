import { bookedOutByProduct } from "../returns/returns-pieces.util";
import { loadLiveUnitsPerBoxByProduct } from "./live-pack-map";
import { QTY_EPSILON } from "./merge-idempotency";
import { bookedPieces } from "./order-stock";

/**
 * W-3175: the lines whose goods the order's own stock log counts as today's box size does. A line sold in whole boxes keeps
 * no size of its own, so once the product's box size changed only the log knows the pieces that left: such a line is not here.
 */
export async function sameSizeLineIds(
  db: any,
  orderId: string,
  held: ReadonlyArray<any>,
): Promise<ReadonlySet<string>> {
  const live = held.filter((l) => l.status !== "CANCELLED");
  const [out, packs] = await Promise.all([
    bookedOutByProduct(db, orderId),
    loadLiveUnitsPerBoxByProduct(
      db,
      live.map((l) => l.productId),
    ),
  ]);
  const agrees = (productId: string | null) => {
    if (!productId) return true; // a line without a product moves no stock
    const lines = live.filter((l) => l.productId === productId);
    const now = bookedPieces(lines, [], packs.get(productId)).before;
    return Math.abs((out.get(productId) ?? 0) - now) <= QTY_EPSILON;
  };
  return new Set(live.filter((l) => agrees(l.productId ?? null)).map((l) => l.id));
}
