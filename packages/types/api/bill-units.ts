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
