import { InvoiceStatus } from "@prisma/client";
import { computeLineSubtotal } from "@routeflow/pricing";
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
  const invoice = { orderId, status: { not: InvoiceStatus.VOID } };
  const discounted = { where: { invoice, discount: { gt: 0 } }, select: { id: true }, take: 1 };
  if ((await db.invoiceItem.findMany(discounted)).length > 0) return new Set();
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
