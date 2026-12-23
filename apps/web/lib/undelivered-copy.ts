import { formatQtySplit, normalizeBoxesPieces, type ShortPickLine } from "@routeflow/pricing";
import type { OrderItem } from "@/lib/api/orders";
import { orderLineName } from "@/lib/product-display";
import { leftToDeliverText } from "@/lib/driver-stop-copy";

/** W-2853: the words for goods a driver didn't deliver. They go back in stock when the stop closes, unless already billed. */
export const REFUSED_STOP_NOTE =
  "Nothing is delivered. Everything on this stop goes back in stock.";
export const UNDO_STOP_QUESTION = "Undo this stop? It goes back on the route.";
export const UNDO_STOP_STOCK_QUESTION =
  "Undo this stop? It goes back on the route, and its goods come out of stock again.";

/** Under a short line on the stop sheet; null when the line is delivered in full. `billed`: an issued invoice charges the order. */
export function notDeliveredText(
  line: ShortPickLine,
  delivered: number | undefined,
  billed: boolean,
  productUnit?: string | null,
): string | null {
  if (delivered === undefined) return null;
  const missing = Math.round((line.orderedQty - delivered) * 1000) / 1000;
  if (!(missing > 0)) return null;
  const count = leftToDeliverText({ ...line, orderedQty: missing }, productUnit);
  return billed
    ? `${count} not delivered.`
    : `${count} not delivered. They go back in stock when you tap Delivered.`;
}

type BackLine = Pick<
  OrderItem,
  "status" | "releasedQty" | "boxes" | "pieces" | "unitsPerBox" | "unitLabel"
>;

/** A line's count in the words the order page uses for it: "4", or "1 box + 4 pcs" on a boxed line. */
export function lineCountText(li: BackLine, qty: number): string {
  const boxed = (li.boxes != null || li.pieces != null) && Number(li.unitsPerBox ?? 0) > 1;
  return boxed
    ? formatQtySplit({
        ...normalizeBoxesPieces({ qty, unitsPerBox: li.unitsPerBox }),
        boxLabel: li.unitLabel ?? null,
      })
    : formatQtySplit({ qty });
}

/** "4 Olive Oil weren't delivered and are already back in stock." for the Record return form, or null when nothing went back. */
export function alreadyBackText(lines: readonly OrderItem[] | null | undefined): string | null {
  const back = (lines ?? []).filter(
    (li) => li.status !== "CANCELLED" && Number(li.releasedQty ?? 0) > 0,
  );
  if (back.length === 0) return null;
  const parts = back.map(
    (li) => `${lineCountText(li, Number(li.releasedQty))} ${orderLineName(li) ?? "item"}`,
  );
  const list =
    parts.length === 1 ? parts[0] : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`;
  return `${list} weren't delivered and are already back in stock.`;
}
