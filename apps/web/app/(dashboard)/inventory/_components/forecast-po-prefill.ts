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

const fmt = (n: number) => String(Math.round(n * 10) / 10);

/** Pieces to order: the row's reorder quantity, else what is short of the reorder point (at least 1). */
function piecesToOrder(row: ForecastRowForPO): number {
  if (row.reorderQty != null && row.reorderQty > 0) return Math.ceil(row.reorderQty);
  return Math.max(Math.ceil((row.reorderPoint ?? 0) - row.currentStock), 1);
}

function reasonOf(row: ForecastRowForPO): string {
  const parts = [`${fmt(row.currentStock)} left`];
  if (row.reorderPoint != null) parts.push(`reorder point ${fmt(row.reorderPoint)}`);
  if (row.avgDailySales > 0) parts.push(`about ${fmt(row.avgDailySales)} a day over 30 days`);
  if (row.daysRemaining != null && Number.isFinite(row.daysRemaining)) {
    const d = Math.round(row.daysRemaining);
    parts.push(`about ${d} ${d === 1 ? "day" : "days"} left`);
  }
  return `Reorder: ${parts.join(", ")}`;
}

/**
 * W-2473: the Create purchase order window's starting line and note for a reorder row. A boxed product
 * (`unitsPerBox` > 1) is ordered as whole cases plus loose pieces, like every PO line; the reorder quantity
 * is pieces, so it is split with the one `@routeflow/pricing` helper, never entered as that many cases.
 */
export function forecastRowToPOPrefill(
  row: ForecastRowForPO,
  product: { unitsPerBox?: number | null } | null | undefined,
): { lines: POLineItem[]; notes: string } {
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
  return { lines: [line], notes: reasonOf(row) };
}
