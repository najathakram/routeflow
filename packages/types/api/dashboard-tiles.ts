// ─── Dashboard tile sources (W-1497 PR2 fix round) ───────────────────────────────────────────────────
//
// One table: each gated dashboard tile -> the endpoint it reads -> that endpoint's pinned permission. A tile's panel AND its
// key figure read this table through `tileMayUse`, nothing else. The values are pinned to the server's PERMISSION_MAP by
// apps/api/src/common/dashboard-tile-sources.spec.ts (the L-072 pattern), so a drift is a red build, never a silent copy.
// The page a tile links to may be guarded differently from the read behind it (e.g. /products is CATALOG, its list read is BASE).

import { endpointAccess, type SurfacePrincipal } from "./surface-access";

export interface DashboardTileSource {
  /** The `Controller.method` the tile's data comes from (a key of the pinned PERMISSION_MAP). */
  endpoint: string;
  /** That endpoint's pinned permission word: "BASE", "ADMIN" or groups joined by "|". */
  access: string;
}

export const DASHBOARD_TILE_SOURCES = {
  "ar-aging": { endpoint: "BookkeepingController.getFinanceDashboard", access: "REPORTS|FINANCE" },
  "overdue-invoices": { endpoint: "InvoicesController.findAll", access: "FINANCE" },
  "low-stock": { endpoint: "ProductsController.findAll", access: "BASE" },
  // W-1497 B1 (A12): the order, dispatch and driver widgets follow the endpoint each one reads. The key figures stay ungated.
  pipeline: { endpoint: "OrdersController.findAll", access: "ORDERS" },
  "urgent-orders": { endpoint: "OrdersController.findAll", access: "ORDERS" },
  "recent-orders": { endpoint: "OrdersController.findAll", access: "ORDERS" },
  "route-runs": { endpoint: "RouteRunsController.findAll", access: "DISPATCH" },
  "driver-status": { endpoint: "DriversController.findAll", access: "BASE" },
  // W-1980: the Operations figures; each reads its own ops-dashboard endpoint.
  "ops.open-pos": { endpoint: "OpsDashboardController.openPurchaseOrders", access: "CATALOG" },
  "ops.stock-value": { endpoint: "OpsDashboardController.stockValue", access: "PRICING" },
  "ops.fill-rate": { endpoint: "OpsDashboardController.routeFillRate", access: "ORDERS" },
  "ops.due-today": { endpoint: "OpsDashboardController.dueToday", access: "ORDERS" },
} as const satisfies Record<string, DashboardTileSource>;

export type DashboardGatedTileId = keyof typeof DASHBOARD_TILE_SOURCES;

/** May this principal see the tile (and its key figure)? The one gate; an id with no source is not gated here. */
export function tileMayUse(principal: SurfacePrincipal, id: string): boolean {
  const source = (DASHBOARD_TILE_SOURCES as Record<string, DashboardTileSource | undefined>)[id];
  return source ? endpointAccess(principal, source.access) : true;
}
