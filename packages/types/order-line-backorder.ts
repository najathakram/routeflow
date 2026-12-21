/**
 * SA-714 R1 / SA-716: the staff-only "Backorder" tag on an order line. `backorderedPieces` is the
 * PIECES of the line sold past available stock, written once by the locked stock section. It is a
 * DISPLAY fact only (never a status, never read by money/stock code), and it is never sent to buyers
 * (not in the customer order allowlist). The tag shows only while the order is still live: a
 * cancelled, delivered or draft order, or a cancelled line, shows none.
 */
export const LIVE_BACKORDER_ORDER_STATUSES: ReadonlySet<string> = new Set([
  "PENDING",
  "CONFIRMED",
  "OUT_FOR_DELIVERY",
  "PARTIALLY_DELIVERED",
]);

export const BACKORDER_TAG_LABEL = "Backorder";

/** Pieces to show on the tag, or 0 when the line carries none (the caller renders nothing for 0). */
export function lineBackorderPieces(
  line: { backorderedPieces?: unknown; status?: string | null },
  orderStatus: string,
): number {
  if (!LIVE_BACKORDER_ORDER_STATUSES.has(orderStatus) || line.status === "CANCELLED") return 0;
  const n = Number(line.backorderedPieces);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/**
 * W-2476: one row of the Backorder report. The API fills `orderDate` with a Date, the wire carries an ISO string
 * (`TDate`). `qty` is TOTAL pieces for a boxed or unit line, so show it through `invoiceLineQtyText` with `boxes`
 * and `pieces`; `backorderedPieces` is a piece count and is never subtracted from it.
 */
export interface BackorderReportRow<TDate = string> {
  orderItemId: string;
  orderId: string;
  orderNumber: string | null;
  orderDate: TDate;
  customerId: string;
  customerName: string;
  productId: string | null;
  /** The product's name, or the line's own free-text name for an unlisted line. */
  productName: string;
  qty: number;
  boxes: number | null;
  pieces: number | null;
  unitLabel: string | null;
  backorderedPieces: number;
  orderStatus: string;
}

export interface BackorderReport<TDate = string> {
  rows: BackorderReportRow<TDate>[];
  /** True when more than the cap matched: the rows are the lines of the most recently entered orders, cut at the cap. */
  truncated: boolean;
}
