/**
 * Row 562 S2a round 2 (R2): the ONE effective unit cost of a product, read by the inventory valuation
 * (`InventoryService.effectiveValue`) and the stock reset preview. STANDARD costing uses the standard cost when it is
 * set, else the average; every other method uses the average. Null when neither is known (never 0).
 */
export function effectiveUnitCost(p: {
  costingMethod: string;
  averageCost: unknown;
  standardCost: unknown;
}): number | null {
  const avg = p.averageCost != null ? Number(p.averageCost) : null;
  if (p.costingMethod === "STANDARD") return p.standardCost != null ? Number(p.standardCost) : avg;
  return avg;
}
