// W-1478: `GET /inventory/stock-position` (apps/api/src/inventory/stock-position.ts). A read-only response DTO the
// purchase-order screens (web Create and Edit, mobile New) share with the API: never redeclare it locally.

/** Hard cap on one lookup: the ids past it are dropped server-side. */
export const MAX_STOCK_POSITION_IDS = 200;

/** Where one product stands, in PIECES (the unit of `Product.currentStock`). */
export interface StockPositionItem {
  productId: string;
  /** `Product.currentStock`: free to sell (placed orders already took theirs). null = a RECIPE product. */
  availablePieces: number | null;
  /** Held by PENDING / CONFIRMED orders that have not left the building (>= 0). null = a RECIPE product. */
  reservedPieces: number | null;
  /** Available + reserved: what is physically in the building. null = a RECIPE product. */
  onHandPieces: number | null;
  /** Still to come on SENT / PARTIAL purchase orders. */
  incomingPieces: number;
  /** How many SENT / PARTIAL purchase orders still bring some. */
  incomingPoCount: number;
  /** Still to come on DRAFT purchase orders (not placed yet, so shown apart). */
  draftPieces: number;
}

export interface StockPositionResponse {
  items: StockPositionItem[];
  /**
   * false when the open-order read hit its window (the newest orders only), so `reservedPieces` may be
   * understated. Callers may show the figure as "at least".
   */
  reservedComplete: boolean;
}
