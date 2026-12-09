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

/** The one badge for each state (tone and sentence-case words): the inventory card and the products list read it. */
export const STOCK_BADGE: Record<
  StockState,
  { variant: "danger" | "warning" | "success"; label: string }
> = {
  out: { variant: "danger", label: "Out of stock" },
  low: { variant: "warning", label: "Low stock" },
  ok: { variant: "success", label: "In stock" },
};
