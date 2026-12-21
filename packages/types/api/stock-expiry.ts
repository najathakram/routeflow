/**
 * W-2481: expiry dates typed when a purchase order is received, and the "Expiring soon" list built from them.
 * Every date is a calendar day (`YYYY-MM-DD`); every quantity is pieces. RouteFlow does not record which units were
 * sold, so the list prints provable limits and one labelled estimate, never a count of what expires.
 */

/** One product with dated receipts in the window. */
export interface ExpiringStockRow {
  productId: string;
  name: string;
  /** Current stock, a fact. Only products above zero are listed. */
  onHand: number;
  /** Facts about the receipts: the earliest date, how many are in the window, how many of those are past. */
  earliestExpiry: string;
  receiptsInWindow: number;
  pastDateReceipts: number;
  /** A provable upper limit: min(sum of the dated receipts' quantities in the window, onHand). */
  mayRemainUpTo: number;
  /** A provable floor: on hand beyond every dated receipt's quantity cannot carry a date. 0 means nothing is claimed. */
  noDateAtLeast: number;
  /** An ESTIMATE, only if the oldest receipts sell first. Never a minimum. */
  likelyIfOldestFirst: number;
  likelyExpiry: string | null;
}

export interface ExpiringStockResponse {
  /** The tenant's today. */
  todayDay: string;
  withinDays: number;
  /** Whether any lot of the tenant carries a date (an empty list is then "nothing in the window", never an all-clear). */
  hasDatedStock: boolean;
  /** More products have dated receipts than the list read. */
  truncated: boolean;
  rows: ExpiringStockRow[];
}

/** One product's dates on a purchase order: the earliest, and how many different dates its lots carry. */
export interface PoLotExpiry {
  productId: string;
  expiryDate: string;
  distinctDates: number;
}

/** An entry of `PATCH purchase-orders/:id` `lotExpiry`: `null` clears the product's date on this order. */
export interface PurchaseOrderLotExpiryInput {
  productId: string;
  expiryDate: string | null;
}
