import type { Invoice } from "@/lib/api/invoices";
import type { AgingData } from "./ArAgingWidget";
import type { Product } from "./LowStockPanel";
import type { ViewMode } from "./ModeSwitcher";

/**
 * Everything the dashboard widgets read. The page owns every data hook (same hooks, same options,
 * same order as before the extraction) and hands the answers down here unchanged.
 */
export interface DashboardWidgetCtx {
  // role / mode
  isOperator: boolean;
  isDriver: boolean;
  isCustomer: boolean;
  viewMode: ViewMode;
  onViewModeChange: (m: ViewMode) => void;
  // add-on and fulfilment gates
  routesAccess: boolean;
  reserveRoutesSlot: boolean;
  capsLoading: boolean;
  shippingAccount: boolean;
  reserveShipSlots: boolean;
  // stat cards
  ordersLoading: boolean;
  activeOrders: number | null;
  readyToShipCount: number | null;
  noTrackingCount: number | null;
  weekStart: string | null | undefined;
  shippedWeekCount: number | null;
  runsLoading: boolean;
  routesToday: number | null;
  driversLoading: boolean;
  driversOnRoad: number | null;
  // finance
  financeLoading: boolean;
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
