import { useOrders } from "@/lib/api/orders";
import { useRouteRuns } from "@/lib/api/routes";
import { useDrivers } from "@/lib/api/drivers";
import { useProducts } from "@/lib/api/products";
import { useFinanceDashboard } from "@/lib/api/finance";
import { useInvoices } from "@/lib/api/invoices";
import { ORDER_STATUS_VALUES } from "@routeflow/types";
import type { OrderStatusValue } from "@routeflow/types";
import { shipCount } from "./shared";
import type { DashboardWidgetCtx } from "./ctx";
import type { Product } from "./LowStockPanel";
import type { TileState } from "./registry";

export const POLL = { refetchInterval: 30_000 };

/** The list params each dashboard widget reads with, shared by the hook calls and the registry's Retry keys. */
export const ROUTE_RUNS_PARAMS = { status: "SCHEDULED" };
export const DRIVER_LIST_PARAMS = { page: 1, limit: 20 };
export const RECENT_ORDERS_PARAMS = { page: 1, limit: 5 };
export const URGENT_ORDERS_PARAMS = { urgent: true, limit: 5 };
export const LOW_STOCK_PARAMS = { isActive: true, stockStatus: "LOW", limit: 5 } as const;
export const OVERDUE_PARAMS = {
  isOverdue: true,
  limit: 5,
  sortBy: "dueDate",
  sortOrder: "asc",
} as const;

/** A placed order's lifecycle status (DRAFT is not an order yet; SA-1101: REFUSED has no tile, a seventh tile changes the
 *  three-by-two phone grid W-1016 pins). Refused orders are reached from the Orders list "Refused" pill. */
export type PipelineStatus = Exclude<OrderStatusValue, "DRAFT" | "REFUSED">;
export const PIPELINE_STATUSES = ORDER_STATUS_VALUES.filter(
  (st): st is PipelineStatus => st !== "DRAFT" && st !== "REFUSED",
);

/** An UNKNOWN figure (request failed or unanswered) is null and renders "—", never a zero. */
const sumKnown = (parts: Array<number | null>): number | null =>
  parts.some((n) => n === null) ? null : parts.reduce<number>((a, n) => a + (n as number), 0);

function useStatusTotal(status: string, options: { refetchInterval?: number; enabled: boolean }) {
  return useOrders({ page: 1, limit: 1, status }, options);
}

/**
 * The per-status order counts: the server's own `meta.total` at limit 1 (REG-B1015, never a count over the newest 100
 * rows). The pipeline strip and the key figures both read them; the same keys dedupe in react-query, so two callers send
 * one request. `terminal` adds the all-time Delivered and Cancelled totals (fetched once, not polled), which only the
 * strip shows.
 */
export function useOrderStatusCounts({
  enabled,
  terminal,
}: {
  enabled: boolean;
  terminal: boolean;
}) {
  const live = { ...POLL, enabled };
  const pending = useStatusTotal("PENDING", live);
  const confirmed = useStatusTotal("CONFIRMED", live);
  const out = useStatusTotal("OUT_FOR_DELIVERY", live);
  // Partly delivered is not terminal (a remainder is still owed), so it is polled like Out for delivery.
  const partly = useStatusTotal("PARTIALLY_DELIVERED", live);
  const delivered = useStatusTotal("DELIVERED", { enabled: enabled && terminal });
  const cancelled = useStatusTotal("CANCELLED", { enabled: enabled && terminal });
  const counts: Record<PipelineStatus, number | null> = {
    PENDING: shipCount(pending),
    CONFIRMED: shipCount(confirmed),
    OUT_FOR_DELIVERY: shipCount(out),
    PARTIALLY_DELIVERED: shipCount(partly),
    DELIVERED: shipCount(delivered),
    CANCELLED: shipCount(cancelled),
  };
  return {
    counts,
    loading: pending.isLoading || confirmed.isLoading || out.isLoading || partly.isLoading,
    activeOrders: sumKnown([
      counts.PENDING,
      counts.CONFIRMED,
      counts.OUT_FOR_DELIVERY,
      counts.PARTIALLY_DELIVERED,
    ]),
  };
}

export interface DashboardDataInput {
  /** The widget ids that are drawn (listed by the layout, in the role's reach, tile not hidden). */
  drawn: ReadonlySet<string>;
  isOperator: boolean;
  isCustomer: boolean;
  readsBusinessData: boolean;
  routesAccess: boolean;
  arState: TileState;
  overdueState: TileState;
  lowStockState: TileState;
  /** The ORDERS tile state (the same gate as the order widgets): the Active orders figure reads GET /orders. */
  ordersState: TileState;
}

/**
 * The reads that feed the key figures and the three ctx-fed panels (AR aging, overdue invoices, low stock). Each is on
 * only when something that shows its answer is drawn AND the person may read it: a hidden or denied widget sends no
 * request. A CUSTOMER's overdue figure keeps its own rule (/invoices scopes to the customer); finance and low stock are
 * staff reads.
 */
export function useDashboardCtxData(i: DashboardDataInput) {
  const stat = i.drawn.has("stat-cards");
  const counts = useOrderStatusCounts({
    enabled: i.readsBusinessData && stat && i.ordersState === "show",
    terminal: false,
  });
  const routeRuns = useRouteRuns(ROUTE_RUNS_PARAMS, { ...POLL, enabled: i.routesAccess && stat });
  // Exact count of ACTIVE drivers (the driver-status list is one page of 20).
  const activeDrivers = useDrivers(
    { page: 1, limit: 1, status: "ACTIVE" },
    { ...POLL, enabled: i.routesAccess && stat },
  );
  const low = useProducts(LOW_STOCK_PARAMS, {
    ...POLL,
    enabled: i.isOperator && i.lowStockState === "show" && (stat || i.drawn.has("low-stock")),
  });
  const finance = useFinanceDashboard({
    ...POLL,
    enabled: i.isOperator && i.arState === "show" && (stat || i.drawn.has("ar-aging")),
  });
  const overdue = useInvoices(OVERDUE_PARAMS, {
    ...POLL,
    enabled:
      (i.isOperator && i.overdueState === "show" && (stat || i.drawn.has("overdue-invoices"))) ||
      (i.isCustomer && stat),
  });
  const revenueRaw = finance.data?.summaryTable?.today?.sales;
  const data: Pick<
    DashboardWidgetCtx,
    | "ordersLoading"
    | "activeOrders"
    | "runsLoading"
    | "routesToday"
    | "driversLoading"
    | "driversOnRoad"
    | "financeLoading"
    | "financeFailed"
    | "onRetryFinance"
    | "showRevenueFigure"
    | "showOverdueFigure"
    | "showLowStockFigure"
    | "showOrdersFigure"
    | "todayRevenue"
    | "arAging"
    | "overdueLoading"
    | "overdueCount"
    | "overdueInvoices"
    | "overdueFailed"
    | "onRetryOverdue"
    | "lowStockLoading"
    | "lowStockTotal"
    | "lowStockProducts"
    | "lowStockFailed"
    | "onRetryLowStock"
  > = {
    ordersLoading: counts.loading || i.ordersState === "loading",
    activeOrders: counts.activeOrders,
    runsLoading: routeRuns.isLoading,
    routesToday: shipCount({ data: routeRuns.data }),
    driversLoading: activeDrivers.isLoading,
    driversOnRoad: shipCount(activeDrivers),
    financeLoading: finance.isLoading || i.arState === "loading",
    financeFailed: finance.isError && !finance.data,
    onRetryFinance: () => void finance.refetch(),
    showRevenueFigure: i.arState === "show" || i.arState === "loading",
    showOverdueFigure: i.overdueState === "show" || i.overdueState === "loading",
    showLowStockFigure: i.lowStockState === "show" || i.lowStockState === "loading",
    showOrdersFigure: i.ordersState === "show" || i.ordersState === "loading",
    todayRevenue: typeof revenueRaw === "number" && Number.isFinite(revenueRaw) ? revenueRaw : null,
    arAging: finance.data?.arAging,
    overdueLoading: overdue.isLoading || i.overdueState === "loading",
    overdueCount: shipCount({ data: overdue.data }),
    overdueInvoices: overdue.data?.data ?? [],
    overdueFailed: overdue.isError && !overdue.data,
    onRetryOverdue: () => void overdue.refetch(),
    lowStockLoading: low.isLoading || i.lowStockState === "loading",
    lowStockTotal: shipCount({ data: low.data }),
    lowStockProducts: (low.data?.data ?? []) as Product[],
    lowStockFailed: low.isError && !low.data,
    onRetryLowStock: () => void low.refetch(),
  };
  return data;
}
