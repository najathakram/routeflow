/** The cost facts every reader of a product's unit cost needs. */
export interface UnitCostFacts {
  costingMethod: string;
  averageCost: unknown;
  standardCost: unknown;
}

/**
 * B1610: the STANDARD half of the one cost rule. A product on STANDARD costing with a standard cost set costs that
 * standard cost; anything else is null here. Readers that must not fall back to today's average (the known piece cost
 * on a sale day, W-1498) read this alone; `effectiveUnitCost` puts the average behind it. No sign check: a caller that
 * treats 0 as unknown says so itself.
 */
export function standardUnitCost(p: UnitCostFacts): number | null {
  return p.costingMethod === "STANDARD" && p.standardCost != null ? Number(p.standardCost) : null;
}

/**
 * Row 562 S2a round 2 (R2): the ONE effective unit cost of a product, read by the inventory valuation
 * (`InventoryService.effectiveValue`), the stock reset preview and the COGS estimate (`resolveUnitCost`, B1610).
 * STANDARD costing uses the standard cost when it is set, else the average; every other method uses the average.
 * Null when neither is known (never 0).
 */
export function effectiveUnitCost(p: UnitCostFacts): number | null {
  return standardUnitCost(p) ?? (p.averageCost != null ? Number(p.averageCost) : null);
}
