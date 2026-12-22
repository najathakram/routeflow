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
