import { normalizeBoxesPieces } from "@routeflow/pricing";
import { emptyPOLine, type POLineItem } from "./purchase-orders-shared";

/** The forecast figures a reorder row carries (stock, rates and the reorder settings are all in pieces). */
export interface ForecastRowForPO {
  productId: string;
  currentStock: number;
  avgDailySales: number;
  daysRemaining: number | null;
  reorderPoint: number | null;
  reorderQty: number | null;
}

/** Pieces to order: the row's reorder quantity, else what is short of the reorder point (at least 1). */
function piecesToOrder(row: ForecastRowForPO): number {
  if (row.reorderQty != null && row.reorderQty > 0) return Math.ceil(row.reorderQty);
  return Math.max(Math.ceil((row.reorderPoint ?? 0) - row.currentStock), 1);
}

/**
 * W-2473: the Create purchase order window's starting line for a reorder row. A boxed product
 * (`unitsPerBox` > 1) is ordered as whole cases plus loose pieces, like every PO line; the reorder quantity
 * is pieces, so it is split with the one `@routeflow/pricing` helper, never entered as that many cases.
 */
export function forecastRowToPOPrefill(
  row: ForecastRowForPO,
  product: { unitsPerBox?: number | null } | null | undefined,
): { lines: POLineItem[] } {
  const pieces = piecesToOrder(row);
  const n = normalizeBoxesPieces({ qty: pieces, unitsPerBox: product?.unitsPerBox });
  const line: POLineItem =
    n.boxes != null
      ? {
          ...emptyPOLine(),
          productId: row.productId,
          boxes: String(n.boxes),
          pieces: String(n.pieces),
        }
      : { ...emptyPOLine(), productId: row.productId, qty: String(n.qty) };
  return { lines: [line] };
}
