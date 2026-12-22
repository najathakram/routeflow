import { TERMINAL_ORDER_STATUSES } from "@routeflow/types";
import { displayProductName, type DisplayProductLike } from "./product-display";
import { normalizeCartLine } from "./buyer-cart-line";
import type { CartItem } from "./buyer-cart";

interface OrderAgainLine {
  status?: string | null;
  productId?: string | null;
  qty: number | string;
  boxes?: number | null;
  pieces?: number | null;
  unitLabel?: string | null;
  product?: (DisplayProductLike & { unit: string; unitsPerBox?: number | null }) | null;
}

/** Order statuses that count as a past order the buyer can order again. */
export const ORDER_AGAIN_STATUSES: string[] = [...TERMINAL_ORDER_STATUSES, "PARTIALLY_DELIVERED"];

/**
 * F32: the cart lines for "Order again". Catalog lines only: a cancelled line (unless the whole order is cancelled) and a seller-added
 * custom line (no product) are not re-ordered. A boxed product's line with no boxes, pieces or unit name
 * counts whole boxes; any other line's quantity is already in pieces. The box split is derived by
 * `normalizeCartLine`, the one place that computes it. Prices are never carried:
 * the cart resolves them fresh from the catalog.
 */
export function orderAgainCartLines(
  lines: OrderAgainLine[],
  orderStatus?: string | null,
): CartItem[] {
  // Row 604 M2: cancelling an order marks EVERY line CANCELLED, so on a cancelled ORDER the line status says nothing.
  const orderCancelled = orderStatus === "CANCELLED";
  const out: CartItem[] = [];
  for (const li of lines) {
    if ((!orderCancelled && li.status === "CANCELLED") || !li.productId || !li.product) continue;
    const count = Math.trunc(Number(li.qty));
    if (!(count > 0)) continue;
    const pack = Math.trunc(Number(li.product.unitsPerBox ?? 0));
    const wholeBoxes = li.boxes == null && li.pieces == null && !li.unitLabel && pack > 1;
    const qty = wholeBoxes ? count * pack : count;
    // B1409: one product is one cart line. A repeated line folds into the first in PIECES (uncapped here: the cart's
    // Add clamps the folded line once and shows one limit line, not one per repeat).
    const at = out.findIndex((l) => l.productId === li.productId);
    if (at >= 0) {
      out[at] = normalizeCartLine({ ...out[at], qty: out[at].qty + qty });
      continue;
    }
    out.push(
      normalizeCartLine({
        productId: li.productId,
        name: displayProductName(li.product),
        unit: li.product.unit,
        unitsPerBox: li.product.unitsPerBox ?? null,
        qty,
      }),
    );
  }
  return out;
}
