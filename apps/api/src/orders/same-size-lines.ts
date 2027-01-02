import { computeLineSubtotal } from "@routeflow/pricing";
import { hasLineDiscount } from "../invoices/correction/sale-invoice-links";
import { withOwnSingles } from "../invoices/loose-line-pack";
import { bookedOutByProduct } from "../returns/returns-pieces.util";
import { loadLiveUnitsPerBoxByProduct } from "./live-pack-map";
import { QTY_EPSILON } from "./merge-idempotency";
import { bookedPieces } from "./order-stock";

/**
 * W-3175: the lines whose goods the order's own stock log counts as today's box size does. A line sold in whole boxes keeps
 * no size of its own, so once the product's box size changed only the log knows the pieces that left: such a line is not here.
 * Nor is a line with a discount of its own, or any line beside one on the invoice: a correction would drop it (W-3647).
 */
export async function sameSizeLineIds(
  db: any,
  orderId: string,
  held: ReadonlyArray<any>,
): Promise<ReadonlySet<string>> {
  if (await hasLineDiscount(db, orderId)) return new Set();
  const live = held.filter((l) => l.status !== "CANCELLED");
  const [out, packs] = await Promise.all([
    bookedOutByProduct(db, orderId),
    loadLiveUnitsPerBoxByProduct(
      db,
      live.map((l) => l.productId),
    ),
  ]);
  // W-3985: pieces sold before the size left as pieces
  const own = await withOwnSingles(
    db,
    live.map((l) => ({ ...l, product: { unitsPerBox: packs.get(l.productId) } })),
  );
  const agrees = (productId: string | null) => {
    if (!productId) return true; // a line without a product moves no stock
    return [live, own].some((all) => {
      const lines = all.filter((l) => l.productId === productId);
      const now = bookedPieces(lines, [], packs.get(productId)).before;
      return Math.abs((out.get(productId) ?? 0) - now) <= QTY_EPSILON;
    });
  };
  const fullPrice = (l: any) =>
    Number(l.subtotal) >
    computeLineSubtotal({
      ...{ unitPrice: Number(l.unitPrice), qty: Number(l.qty), boxes: l.boxes, pieces: l.pieces },
      unitsPerBox: Number(l.unitsPerBox ?? packs.get(l.productId) ?? 0),
      freeUnits: Number(l.promoFreeUnits ?? 0),
    }) -
      0.011;
  return new Set(live.filter((l) => agrees(l.productId ?? null) && fullPrice(l)).map((l) => l.id));
}
