import type { SelectableCostingMethod } from "@routeflow/types";

/**
 * W-1964 (owner 2026-12-12, W-1962 Q4 box 3 "Allow, with a warning"): the one sentence shown before a product that
 * holds stock is switched to another costing method. STANDARD is the owner's text verbatim. LAST_COST is the owner's
 * text from the 2026-12-12 question box: stock is valued at average cost under every method except Standard, so
 * Last cost changes how new sales are costed, not the stock on hand. AVCO follows the Standard shape.
 */
export const COSTING_SWITCH_SENTENCE: Record<SelectableCostingMethod, string> = {
  STANDARD:
    "Switch this product to standard cost? From today its stock is valued at standard cost. Past sales keep their cost.",
  AVCO: "Switch this product to average cost? From today its stock is valued at average cost. Past sales keep their cost.",
  LAST_COST:
    "Switch this product to last cost? From today new sales are costed at the latest purchase price. Stock on hand keeps its average cost. Past sales keep their cost.",
};

/** Shown beside the disabled Standard option while the product has no standard cost (the picker never sends one). */
export const NEEDS_STANDARD_COST_HINT = "Needs a standard cost first";

/**
 * The method a product is COSTED by: a stored FIFO/LIFO (retired) is average cost, same as the server's
 * `effectiveCostingMethod` (apps/api/src/inventory/costing-method-policy.ts). A missing value is AVCO, the default.
 */
export function effectiveCostingMethod(stored: string | null | undefined): SelectableCostingMethod {
  return stored === "STANDARD" || stored === "LAST_COST" ? stored : "AVCO";
}

/** True when the product has a usable standard cost (null, absent, 0 and "0.00" are not). */
export function hasStandardCost(standardCost: string | number | null | undefined): boolean {
  if (standardCost == null) return false;
  const n = Number(standardCost);
  return Number.isFinite(n) && n > 0;
}
