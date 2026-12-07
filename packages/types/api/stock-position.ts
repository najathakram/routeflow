// W-1478: `GET /inventory/stock-position` (apps/api/src/inventory/stock-position.ts). A read-only response DTO the
// purchase-order screens (web Create and Edit, mobile New) share with the API: never redeclare it locally.

/** Hard cap on one lookup: the ids past it are dropped server-side. */
export const MAX_STOCK_POSITION_IDS = 200;

/** Where one product stands, in PIECES (the unit of `Product.currentStock`). */
export interface StockPositionItem {
  productId: string;
  /** `Product.currentStock`: free to sell (placed orders already took theirs). null = a RECIPE product. */
  availablePieces: number | null;
  /**
   * Still to deliver from the building (>= 0): qty - deliveredQty on non-cancelled lines of PENDING, CONFIRMED and
   * PARTIALLY_DELIVERED orders, counter sales excluded, whatever has been invoiced. OUT_FOR_DELIVERY is on a truck
   * and not counted. null = a RECIPE product.
   */
  reservedPieces: number | null;
  /** availablePieces + reservedPieces: what is in the building until delivered. null = a RECIPE product. */
  onHandPieces: number | null;
  /** Still to come on SENT / PARTIAL purchase orders. */
  incomingPieces: number;
  /** How many SENT / PARTIAL purchase orders still bring some. */
  incomingPoCount: number;
  /** Still to come on DRAFT purchase orders (not placed yet, so shown apart). */
  draftPieces: number;
  /**
   * W-1479, per PIECE; present ONLY for a caller `maySeeCost` admits (apps/api/src/common/cost-fields.ts), absent
   * otherwise. `averageCost` is the effective unit cost (null when never costed); `lastPoPrice` is the `unitCost`
   * of the line on the newest purchase order that received the product, PARTIAL, RECEIVED or CLOSED, not the PO being edited (null with no history). "Last PO price", not the ledger last cost; `pricePerUnit` is the retail price the
   * margin reads against.
   */
  averageCost?: number | null;
  lastPoPrice?: number | null;
  pricePerUnit?: number | null;
}

export interface StockPositionResponse {
  items: StockPositionItem[];
  /**
   * false when the placed-order read hit its window (the newest 2000 orders only), so `reservedPieces` may be
   * understated. Callers may show the figure as "at least".
   */
  reservedComplete: boolean;
}
