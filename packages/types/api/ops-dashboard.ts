// W-1980 PR A: the four operations figures the dashboard reads (apps/api/src/ops-dashboard). The server computes every figure.

/** Route fill rate looks back this many tenant days, today included. */
export const FILL_RATE_WINDOW_DAYS = 30;
/** The run-out list default (W-1980 PR A0; a tenant setting may supply it later). */
export const RUNS_OUT_DEFAULT_DAYS = 7;

export interface OpenPurchaseOrdersFigure {
  open: number;
  late: number;
  drafts: number;
}
export interface StockValueFigure {
  totalValue: number;
  missingCostCount: number;
  productCount: number;
}
export interface RouteFillRateFigure {
  ordersInFull: number;
  ordersCounted: number;
  ordersShort: number;
  refused: number;
  /** Delivered pieces / ordered pieces x 100, one decimal; null when nothing was ordered. */
  itemsPercent: number | null;
}
export interface DueTodayFigure {
  due: number;
  done: number;
  refused: number;
  toGo: number;
}
