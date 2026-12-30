import { roundMoney } from "@routeflow/pricing";
import { piecesPerQtyOf } from "../credit-notes/line-credit-headroom";

type Line = {
  id: string;
  status?: unknown;
  qty?: unknown;
  subtotal?: unknown;
  product?: { unitsPerBox?: number | null } | null;
};

/**
 * W-3747: does this edit change what a held line's goods are worth by the piece? Asked of the money the lines store, before
 * and after the writes, never of a list of fields: a new price, unit, box size, free units or line discount all show here.
 */
export async function pricesMoved(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- a transaction client
  tx: any,
  orderId: string,
  before: readonly object[],
): Promise<boolean> {
  const now: Line[] = await tx.orderItem.findMany({
    where: { orderId },
    include: { product: { select: { unitsPerBox: true } } },
  });
  const pieces = (l: Line) => Number(l.qty) * (piecesPerQtyOf(l as never) || 1);
  return (before as Line[]).some((was) => {
    const is = now.find((l) => l.id === was.id);
    if (!is || is.status === "CANCELLED") return false;
    const had = pieces({ ...was, product: is.product }); // the locked read has no product: both sides use the same pack
    if (!(had > 0) || !(pieces(is) > 0)) return false;
    const same = (Number(was.subtotal) * pieces(is)) / had;
    return Math.abs(roundMoney(same) - Number(is.subtotal)) > 0.011;
  });
}
