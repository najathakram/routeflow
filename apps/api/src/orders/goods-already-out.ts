import { deliveredBasisByLine, type DeliveredBasis } from "../invoices/delivered-basis-by-line";
import { bookedOutByProduct, returnedPiecesByProduct } from "../returns/returns-pieces.util";
import { STOCK_SETTLE_SELECT, toPieces } from "./order-stock";

const round3 = (n: number) => Math.round(n * 1000) / 1000;

/**
 * W-3158: goods leave the shelf once. On a delivered order a raise first uses up the goods the customer already has and the
 * bill no longer lists (a line taken off, or cut below its delivered count), so a line taken off a draft and added again, in
 * any count or pack, never books the same goods twice. What it uses is held to what is really out: the order's own SALE rows
 * less what live returns brought back, beyond `requested` (the order's lines after the edit, in pieces). Goods that left but
 * were never delivered (refused, or short on the visit) may still be on the truck, so they are not used.
 *
 * It only makes a raise smaller. A credit is untouched: goods come back by a Return or a "came back" answer (R-612). Any other
 * status stays as it was: before the delivery a cut credits the shelf by itself, so a raise after it is a real one. No SALE
 * rows, a return whose size is unknown, or a correction that puts a delivered count back above the line's quantity (the undo
 * of "never left"): the raise stays whole. The caller holds the Order lock and the product locks, and has written the lines.
 */
export async function lessGoodsAlreadyOut(
  db: any,
  order: { id: string; status: string },
  deltas: Map<string, number>,
  requested: ReadonlyMap<string, number>,
  products: ReadonlyArray<{ id: string; unitsPerBox?: unknown }>,
  corrected?: ReadonlyMap<string, number>,
): Promise<void> {
  const raised = [...deltas].filter(([, delta]) => delta > 0);
  if (raised.length === 0 || order.status !== "DELIVERED") return;
  const lines: any[] = await db.orderItem.findMany({
    where: { orderId: order.id, productId: { in: raised.map(([id]) => id) } },
    select: STOCK_SETTLE_SELECT,
  });
  const bookedOut = await bookedOutByProduct(db, order.id);
  const returned = await returnedPiecesByProduct(db, order.id);
  let rows: DeliveredBasis | undefined;
  for (const [id, delta] of raised) {
    const mine = lines.filter((l) => l.productId === id);
    const back = returned[id] ?? { pieces: 0 };
    if ("unknown" in back || mine.some((l) => (corrected?.get(l.id) ?? 0) > Number(l.qty)))
      continue;
    const pack = products.find((p) => p.id === id)?.unitsPerBox;
    const counted = mine.some((l) => Number(l.deliveredQty) > 0);
    // no count and no delivery row on any line of the product (an old sale): what is out is all there is to go by
    rows ??= counted ? undefined : await deliveredBasisByLine(db, order.id);
    const noRecord = !counted && !mine.some((l) => rows!.byLineId.has(l.id));
    const leftOver = noRecord
      ? delta
      : mine.reduce((n, l) => {
          const unbilled = Number(l.deliveredQty) - (l.status === "CANCELLED" ? 0 : Number(l.qty));
          return n + toPieces(l, Math.max(0, unbilled), pack as any);
        }, 0);
    const out = (bookedOut.get(id) ?? 0) - back.pieces;
    const left = round3(
      Math.min(delta, Math.max(0, (requested.get(id) ?? 0) - out, delta - leftOver)),
    );
    if (left > 0) deltas.set(id, left);
    else deltas.delete(id);
  }
}
