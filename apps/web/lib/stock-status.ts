import { lowStockThreshold } from "@routeflow/types";

export type StockState = "out" | "low" | "ok";

/**
 * The one rule for how a stock figure reads: out at zero or below, low at or below the reorder
 * point (5 when none is set), otherwise fine. The table's Current stock colour and the card's
 * status and amount tone both read it, so they always agree.
 */
export function stockState(item: {
  currentStock: number;
  reorderPoint?: number | null;
}): StockState {
  if (item.currentStock <= 0) return "out";
  if (item.currentStock <= lowStockThreshold(item.reorderPoint)) return "low";
  return "ok";
}
