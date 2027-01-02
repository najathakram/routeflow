import { roundMoney } from "@routeflow/pricing";
import { piecesPerQtyOf } from "../credit-notes/line-credit-headroom";
import { fullDiscount, LINE_DISCOUNT_INCLUDE, takenDiscount } from "./line-discounts";

type Line = {
  id: string;
  status?: unknown;
  qty?: unknown;
  subtotal?: unknown;
  product?: { unitsPerBox?: number | null } | null;
  lineDiscount?: unknown;
  invoiceItems?: any; // eslint-disable-line @typescript-eslint/no-explicit-any -- an old line's discount is read from them
};

/**
 * W-3747: does this edit change what a held line's goods are worth by the piece? Asked of the money the lines store, before
 * and after the writes, never of a list of fields: a new price, unit, box size, free units or line discount all show here. A line's
 * discount is a fixed amount, so it is taken off that comparison: a new quantity alone moves no price (W-3647).
 */
export async function pricesMoved(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- a transaction client
  tx: any,
  orderId: string,
  before: readonly object[],
): Promise<boolean> {
  const now: Line[] = await tx.orderItem.findMany({
    where: { orderId },
    include: LINE_DISCOUNT_INCLUDE,
  });
  const pieces = (l: Line) => Number(l.qty) * (piecesPerQtyOf(l as never) || 1);
  return (before as Line[]).some((was) => {
    const is = now.find((l) => l.id === was.id);
    if (!is || is.status === "CANCELLED") return false;
    const old = { ...was, product: is.product, invoiceItems: is.invoiceItems } as any; // eslint-disable-line @typescript-eslint/no-explicit-any -- the locked read has neither: both sides use the same pack and bills
    const had = pieces(old);
    if (!(had > 0) || !(pieces(is) > 0)) return false;
    if (roundMoney(fullDiscount(old) - fullDiscount(is as never))) return true;
    const worth = (l: Line) => Number(l.subtotal) + takenDiscount(l as never);
    return Math.abs(roundMoney((worth(old) * pieces(is)) / had) - worth(is)) > 0.011;
  });
}

/** What a line says about its goods: a change of any of these is more than a new price. */
const GOODS = [
  ...["id", "productId", "status", "unitLabel", "unitsPerBox", "qty", "promoFreeUnits"],
  "deliveredQty",
];

/** W-3353: prices moved, and every line is still the same goods. */
export async function onlyPricesMoved(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- a transaction client
  tx: any,
  orderId: string,
  before: readonly object[],
): Promise<boolean> {
  const goods = (lines: readonly object[]) =>
    lines
      .map((l: Record<string, unknown>) =>
        GOODS.map((k) => String((l[k] as string | number | null) || 0)),
      )
      .sort()
      .join("|");
  const now = await tx.orderItem.findMany({ where: { orderId } });
  return goods(before) === goods(now) && (await pricesMoved(tx, orderId, before));
}
