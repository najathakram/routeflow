import type { Invoice } from "@/lib/api/invoices";
import type { AgingData } from "./ArAgingWidget";
import type { Product } from "./LowStockPanel";
import type { OpsFigureAccess } from "./OpsFigures";

/**
 * What the dashboard widgets are handed. The role and add-on fields come from the page; the figures that several
 * widgets share (key figures, finance, overdue, low stock) come from use-dashboard-queries.ts. A widget that is the
 * only reader of its data (pipeline, urgent orders, route runs, driver status, recent orders, shipping cards) owns
 * its own hook instead and reads nothing from here but the role and add-on fields.
 */
export interface DashboardWidgetCtx {
  // role / mode
  isOperator: boolean;
  isDriver: boolean;
  isCustomer: boolean;
  /** Not a DRIVER base role: /orders and /invoices are OPERATOR+CUSTOMER only (#2254). */
  readsBusinessData: boolean;
  // add-on and fulfilment gates
  routesAccess: boolean;
  reserveRoutesSlot: boolean;
  /** W-2923: "Invoices only": nothing about orders, routes or drivers is drawn. */
  invoicesOnly?: boolean;
  capsLoading: boolean;
  shippingAccount: boolean;
  reserveShipSlots: boolean;
  // key figures that share a data source with a panel: the same gate as that panel (tileState), hidden when false
  showRevenueFigure: boolean;
  showOverdueFigure: boolean;
  showLowStockFigure: boolean;
  /** The Active orders figure reads GET /orders: the same ORDERS gate as the order widgets. */
  showOrdersFigure: boolean;
  /** W-1980: which Operations figures this person may see (each a DASHBOARD_TILE_SOURCES row). */
  opsFigures: OpsFigureAccess;
  // stat cards
  ordersLoading: boolean;
  activeOrders: number | null;
  runsLoading: boolean;
  routesToday: number | null;
  driversLoading: boolean;
  driversOnRoad: number | null;
  // finance
  financeLoading: boolean;
  financeFailed: boolean;
  onRetryFinance: () => void;
  todayRevenue: number | null;
  arAging: AgingData | null | undefined;
  // overdue invoices
  overdueLoading: boolean;
  overdueCount: number | null;
  overdueInvoices: Invoice[];
  overdueFailed: boolean;
  onRetryOverdue: () => void;
  // low stock
  lowStockLoading: boolean;
  lowStockTotal: number | null;
  lowStockProducts: Product[];
  lowStockFailed: boolean;
  onRetryLowStock: () => void;
}

/** The role and add-on fields a widget's "is it drawn at all" rule reads (no data). */
export type DashboardGateCtx = Pick<
  DashboardWidgetCtx,
  | "isOperator"
  | "isDriver"
  | "isCustomer"
  | "readsBusinessData"
  | "routesAccess"
  | "reserveRoutesSlot"
  | "invoicesOnly"
>;
