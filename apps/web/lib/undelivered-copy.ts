import { formatQtySplit, normalizeBoxesPieces } from "@routeflow/pricing";
import type { OrderItem } from "@/lib/api/orders";
import { orderLineName } from "@/lib/product-display";

/** W-2853: the words for goods a driver didn't deliver. They go back in stock when the stop closes, unless already billed. */
export const REFUSED_STOP_NOTE =
  "Nothing is delivered. Everything on this stop goes back in stock.";
export const UNDO_STOP_QUESTION = "Undo this stop? It goes back on the route.";
export const UNDO_STOP_STOCK_QUESTION =
  "Undo this stop? It goes back on the route, and its goods come out of stock again.";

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
