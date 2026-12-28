import { goodsUsedAgain } from "@routeflow/pricing";
import type { OrderGoodsOut } from "@routeflow/types";
import { deliveredBasisByLine, type DeliveredBasis } from "../invoices/delivered-basis-by-line";
import { bookedOutByProduct, returnedPiecesByProduct } from "../returns/returns-pieces.util";
import { STOCK_SETTLE_SELECT, toPieces } from "./order-stock";

const round3 = (n: number) => Math.round(n * 1000) / 1000;

/**
 * W-3158: goods leave the shelf once. On a delivered order a raise first uses up the goods the customer already has and the
 * bill no longer lists (a line taken off, or cut below its delivered count), held to what is really out: the order's SALE
 * rows less what live returns brought back. Goods that left but were never delivered may still be on the truck: not used.
 *
 * It only makes a raise smaller; goods come back by a Return or a "came back" answer (R-612). The raise stays whole before
 * the delivery (a cut credits the shelf by itself there), with no SALE rows, with a return of unknown size, and when a
 * correction puts a delivered count back above the line's quantity (the undo of "never left"). The caller holds the locks.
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
    const asked = requested.get(id) ?? 0;
    const left = round3(delta - goodsUsedAgain(delta, asked, out, asked - delta + leftOver));
    if (left > 0) deltas.set(id, left);
    else deltas.delete(id);
  }
}

/**
 * W-3158: the counts behind the note both edit pages show BEFORE Save. A read, never a gate, with no stock figure in it.
 * `door`: what a cut puts back on the shelf. A draft's: nothing. A sent invoice's: what a visit left undelivered (the
 * customer keeps the rest). The order page's: all of it, because a counted line is cut there only as a correction.
 */
export async function orderGoodsOut(
  db: any,
  orderId: string | null | undefined,
  door: "draft" | "sent" | "order",
): Promise<OrderGoodsOut[]> {
  const order = orderId
    ? await db.order.findFirst({
        where: { id: orderId, status: "DELIVERED" },
        select: {
          lineItems: {
            select: { ...STOCK_SETTLE_SELECT, product: { select: { unitsPerBox: true } } },
          },
        },
      })
    : null;
  if (!order) return [];
  const bookedOut = await bookedOutByProduct(db, orderId!);
  const returned = await returnedPiecesByProduct(db, orderId!);
  const rows = await deliveredBasisByLine(db, orderId!);
  return [...bookedOut].flatMap(([productId, booked]) => {
    const mine = order.lineItems.filter((l: any) => l.productId === productId);
    const back = returned[productId] ?? { pieces: 0 };
    if ("unknown" in back) return [];
    const sum = (of: (l: any) => number) =>
      round3(mine.reduce((n: number, l: any) => n + toPieces(l, of(l), l.product?.unitsPerBox), 0));
    const billed = (l: any) => (l.status === "CANCELLED" ? 0 : Number(l.qty));
    const counted = (l: any) => Number(l.deliveredQty) > 0 || rows.byLineId.has(l.id);
    const short = (l: any) =>
      rows.byLineId.has(l.id) ? Math.max(0, billed(l) - Number(l.deliveredQty)) : 0;
    const out = round3(booked - back.pieces);
    return {
      ...{ productId, booked, out, asked: sum(billed) },
      packed: Number(mine[0]?.product?.unitsPerBox) > 1,
      kept: mine.some(counted) ? sum((l) => Math.max(billed(l), Number(l.deliveredQty))) : out,
      back:
        door === "draft" ? 0 : sum(door === "sent" ? short : (l) => (counted(l) ? billed(l) : 0)),
    };
  });
}
