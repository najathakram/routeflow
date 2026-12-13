import { useQuery } from "@tanstack/react-query";
import type {
  DueTodayFigure,
  OpenPurchaseOrdersFigure,
  RouteFillRateFigure,
  StockValueFigure,
} from "@routeflow/types";
import { apiClient } from "../api-client";

/** W-1980: the four Operations figures. Each is its own read, so a denied or failed one never takes the others down. */
export const OPS_FIGURE_PATHS = {
  "ops.open-pos": "open-purchase-orders",
  "ops.stock-value": "stock-value",
  "ops.fill-rate": "route-fill-rate",
  "ops.due-today": "due-today",
} as const;
export type OpsFigureId = keyof typeof OPS_FIGURE_PATHS;

interface OpsFigureShapes {
  "ops.open-pos": OpenPurchaseOrdersFigure;
  "ops.stock-value": StockValueFigure;
  "ops.fill-rate": RouteFillRateFigure;
  "ops.due-today": DueTodayFigure;
}

export const opsFigureKey = (id: OpsFigureId) => ["ops-dashboard", id] as const;

export function useOpsFigure<K extends OpsFigureId>(id: K, enabled: boolean) {
  return useQuery<OpsFigureShapes[K]>({
    queryKey: opsFigureKey(id),
    queryFn: () => apiClient.get(`/ops-dashboard/${OPS_FIGURE_PATHS[id]}`).then((r) => r.data),
    enabled,
    // A refused read (403) will not change by asking again: no retry, so the card never shows a placeholder first.
    retry: (n, e) => (e as { response?: { status?: number } }).response?.status !== 403 && n < 3,
    staleTime: 60_000,
    refetchInterval: 5 * 60_000,
  });
}
