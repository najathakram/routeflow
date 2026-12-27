/**
 * W-2213: GET /vendor-bills/last-units?supplierId=&productIds=a,b: the unit a supplier last billed a
 * product in. Box of N = `packSize` N with no label; Piece = a `unitLabel` with no pack. A product the
 * supplier never billed in a stated unit has no row. `pieceCost` is per piece, 4 dp.
 */
export interface LastBilledUnit {
  productId: string;
  packSize: number | null;
  unitLabel: string | null;
  pieceCost: number;
}

/**
 * W-3053: GET /vendor-bills/last-prices?supplierId=&productIds=a,b: what a supplier last charged for a product, one
 * row per case size. `unitCost` is the bill's own price for that pack (1: by the piece, null: the line didn't say).
 */
export interface LastBilledPrice {
  productId: string;
  packSize: number | null;
  unitCost: number;
  /** The bill's date, or the day it was received if that is earlier. ISO. */
  billedOn: string;
}
