// W-2207: a cost write names the unit its figure is in. Storage is unchanged (one cost per piece); `per` tells the
// server how to read the figure, and the server resolves the factor itself inside the write's lock.

/** "pack" (the product's box), "base" (one piece), or a ProductUnit id. Same refs as the price ladder. */
export type UnitRef = string;

/** Optional on every cost write. Absent `per` keeps the per-piece contract (stale tabs, the paused mobile app). */
export interface CostUnitFields {
  per?: UnitRef;
  /** Pieces in `per` as the client saw them. A different size on the server answers 409 COST_UNIT_STALE. */
  expectedFactor?: number;
  /** The person confirmed the figure after a 409 COST_UNIT_CHECK; the ask is skipped. */
  unitConfirmed?: boolean;
}

/**
 * Body of the 409 COST_UNIT_CHECK. Both figures are the cost of one `factor`-piece pack ("a box"): `asTyped` is
 * what the figure means as read, `alt` what it would be if it meant the other unit. Nothing was written.
 */
export interface CostUnitCheckBody {
  /** `API_ERROR_CODES.COST_UNIT_CHECK`. */
  code: string;
  message: string;
  asTyped: number;
  alt: number;
  factor: number;
}

/**
 * Body of the 409 COST_UNIT_STALE: `factor` is the pieces in the named size now, null when the size is gone. Nothing was
 * written. A figure for one piece never gets this: a piece is a piece whatever happens to the pack.
 */
export interface CostUnitStaleBody {
  /** `API_ERROR_CODES.COST_UNIT_STALE`. */
  code: string;
  message: string;
  factor: number | null;
}

export type CostUnitRefusal = CostUnitCheckBody | CostUnitStaleBody;

/** What bulk Set cost answers: `rows` need the person and were not written; every other row is saved. */
export interface BulkSetCostResult {
  updated: number;
  movementIds: string[];
  rows: (CostUnitRefusal & { productId: string })[];
}
