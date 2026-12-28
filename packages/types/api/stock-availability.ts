// SA-1086: `GET /orders/stock-availability` (apps/api/src/orders/stock-availability.ts). A read-only
// response DTO the order screens' live stock note shares with the API: never redeclare it locally.

/** What is left of one product, in PIECES (`Product.currentStock`) — never cases. */
export interface StockAvailabilityItem {
  productId: string;
  availablePieces: number;
}

export interface StockAvailability {
  /** The SAME boolean the save path resolves: true = an over-stock line is accepted, false = refused. */
  allowOversell: boolean;
  /** One entry per product the tenant can see; a recipe product is left out (no honest number). */
  items: StockAvailabilityItem[];
}

/** W-3158: `GET /orders/:id/goods-out` and `/invoices/:id/goods-out`: one product of a delivered order, in PIECES. */
export interface OrderGoodsOut {
  productId: string;
  /** On the order now. */
  asked: number;
  /** Left the shelf for this order; `out` less what came back. */
  booked: number;
  out: number;
  /** Billed or with the customer: what the order holds before the edit. */
  kept: number;
  /** The most a cut on this page puts back on the shelf. */
  back: number;
  /** Sold in packs, so a count says its base word. */
  packed: boolean;
}
