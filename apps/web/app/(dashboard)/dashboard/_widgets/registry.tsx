import * as React from "react";
import {
  DASHBOARD_TILE_SOURCES,
  tileMayUse,
  type DashboardLayoutWidgetId,
  type SurfacePrincipal,
} from "@routeflow/types";
import type { DashboardGateCtx, DashboardWidgetCtx } from "./ctx";
import { ArAgingSlot } from "./ArAgingWidget";
import { DriverStatusSlot } from "./DriverStatus";
import { LowStockSlot } from "./LowStockPanel";
import { OPS_FIGURE_IDS, OpsFiguresSlot } from "./OpsFigures";
import { OrderPipelineSlot } from "./OrderPipeline";
import { OverdueInvoicesSlot } from "./OverdueInvoicesPanel";
import { RecentOrdersSlot } from "./RecentOrders";
import { ROUTE_RUNS_TITLE, RouteRunsSlot } from "./RouteRuns";
import { StatCardsSlot } from "./StatCards";
import { UrgentOrdersSlot } from "./UrgentOrders";
import { FINANCE_DASHBOARD_KEY } from "@/lib/api/finance";
import { invoicesKey } from "@/lib/api/invoices";
import { productsKey } from "@/lib/api/products";
import { ordersKey } from "@/lib/api/orders";
import { routeRunsKey } from "@/lib/api/routes";
import { driversKey } from "@/lib/api/drivers";
import {
  DRIVER_LIST_PARAMS,
  LOW_STOCK_PARAMS,
  OVERDUE_PARAMS,
  RECENT_ORDERS_PARAMS,
  ROUTE_RUNS_PARAMS,
  URGENT_ORDERS_PARAMS,
} from "./use-dashboard-queries";
import { WidgetFrame } from "./WidgetFrame";
import { AR_AGING_MIN_H, LOW_STOCK_MIN_H, OVERDUE_PANEL_MIN_H } from "./shared";

/** The ids come from the shared list (packages/types/api/dashboard-layout.ts); a test pins the rows below to it. */
export type DashboardWidgetId = DashboardLayoutWidgetId;

/** Where the operator's denied groups stand: read and known, still loading, or the read failed. */
export type PermsState = "known" | "loading" | "failed";

/** What a slot shows: the tile, nothing, its own skeleton (groups loading), or one "could not check" line. */
export type TileState = "show" | "hide" | "loading" | "failed";

/** Where a widget sits on the page: alone (full), in the two-up finance row (half), or in the main or side column of the middle row. */
export type WidgetBand = "full" | "half" | "main" | "side";

export interface DashboardWidget {
  id: DashboardWidgetId;
  title: string;
  /** One line for the Add widgets sheet. */
  description: string;
  /**
   * `ready` is true once the tile is allowed and the person's groups are known: a widget that owns its read turns it on
   * only then (`enabled: drawn && allowed`; being mounted means drawn), so a denied or still-unknown tile sends nothing.
   */
  component: React.ComponentType<{ ctx: DashboardWidgetCtx; ready: boolean }>;
  band: WidgetBand;
  /** The role and add-on rule the page used to inline around the section (before the layout, nothing else hides it). */
  drawnFor?: (gate: DashboardGateCtx) => boolean;
  /**
   * May this principal see the tile (W-1497 PR2)? Every row asks `tileMayUse`, the one gate: a gated tile follows the pinned
   * permission of the endpoint it reads (DASHBOARD_TILE_SOURCES), not the page it links to. The page's own role gates
   * still decide WHERE and WHEN. Server permissions only log today, so the dashboard follows the pinned permission ahead
   * of enforcement.
   */
  mayUse: (principal: SurfacePrincipal) => boolean;
  /** The loading flag the tile's own skeleton reads; set while the operator's groups are unknown, so the space is reserved. */
  loadingPatch?: Partial<DashboardWidgetCtx>;
  /** Try again for a widget fed by a shared read (the others own their query and refetch on remount). */
  retry?: (ctx: DashboardWidgetCtx) => void;
  /** The cached reads this widget draws from (key prefixes); Retry resets them before it redraws. */
  queryKeys?: () => readonly (readonly unknown[])[];
  /** Reserved height class for the widget's error line. */
  minH?: string;
}

/** The widget's title (the id itself for one the table does not know). */
export const widgetTitle = (id: string): string =>
  DASHBOARD_WIDGETS.find((w) => w.id === id)?.title ?? id;

/** Every dashboard widget, in the order the page renders them. */
export const DASHBOARD_WIDGETS: readonly DashboardWidget[] = [
  {
    id: "stat-cards",
    title: "Key figures",
    description: "Today's revenue, active orders and the other key figures",
    band: "full",
    component: StatCardsSlot,
    mayUse: (p) => tileMayUse(p, "stat-cards"),
  },
  {
    id: "pipeline",
    title: "Order pipeline",
    description: "Orders by status, from new to delivered",
    band: "full",
    component: OrderPipelineSlot,
    mayUse: (p) => tileMayUse(p, "pipeline"),
    drawnFor: (g) => g.isOperator && !g.invoicesOnly,
  },
  {
    id: "ar-aging",
    title: "AR aging",
    description: "What customers owe, by how late it is",
    band: "half",
    drawnFor: (g) => g.isOperator,
    component: ArAgingSlot,
    mayUse: (p) => tileMayUse(p, "ar-aging"),
    loadingPatch: { financeLoading: true },
    retry: (c) => c.onRetryFinance(),
    queryKeys: () => [FINANCE_DASHBOARD_KEY],
    minH: AR_AGING_MIN_H,
  },
  {
    id: "overdue-invoices",
    title: "Overdue invoices",
    description: "Unpaid invoices past their due date",
    band: "half",
    drawnFor: (g) => g.isOperator,
    component: OverdueInvoicesSlot,
    mayUse: (p) => tileMayUse(p, "overdue-invoices"),
    loadingPatch: { overdueLoading: true },
    retry: (c) => c.onRetryOverdue(),
    queryKeys: () => [invoicesKey(OVERDUE_PARAMS)],
    minH: OVERDUE_PANEL_MIN_H,
  },
  {
    id: "urgent-orders",
    title: "Urgent orders",
    description: "Orders that are due soon or late",
    band: "main",
    component: UrgentOrdersSlot,
    mayUse: (p) => tileMayUse(p, "urgent-orders"),
    queryKeys: () => [ordersKey(URGENT_ORDERS_PARAMS)],
    drawnFor: (g) => g.isOperator && !g.invoicesOnly,
  },
  {
    id: "route-runs",
    title: ROUTE_RUNS_TITLE,
    description: "Route runs scheduled or on the road",
    band: "main",
    component: RouteRunsSlot,
    mayUse: (p) => tileMayUse(p, "route-runs"),
    queryKeys: () => [routeRunsKey(ROUTE_RUNS_PARAMS)],
    drawnFor: (g) => (g.isOperator || g.isDriver) && (g.routesAccess || g.reserveRoutesSlot),
  },
  {
    id: "driver-status",
    title: "Driver status",
    description: "Who is driving, and who is free",
    band: "side",
    component: DriverStatusSlot,
    mayUse: (p) => tileMayUse(p, "driver-status"),
    queryKeys: () => [driversKey(DRIVER_LIST_PARAMS)],
    drawnFor: (g) => g.isOperator && (g.routesAccess || g.reserveRoutesSlot),
  },
  {
    id: "low-stock",
    title: "Low stock",
    description: "Products running low",
    band: "side",
    drawnFor: (g) => g.isOperator,
    component: LowStockSlot,
    mayUse: (p) => tileMayUse(p, "low-stock"),
    loadingPatch: { lowStockLoading: true },
    retry: (c) => c.onRetryLowStock(),
    queryKeys: () => [productsKey(LOW_STOCK_PARAMS)],
    minH: LOW_STOCK_MIN_H,
  },
  {
    id: "ops-figures",
    title: "Operations",
    description:
      "Open purchase orders, stock value, route orders in full and what is due out today",
    band: "full",
    component: OpsFiguresSlot,
    // Shown when at least one of its four figures is allowed; each figure checks its own gate (OpsFigures.tsx).
    mayUse: (p) => OPS_FIGURE_IDS.some((id) => tileMayUse(p, id)),
    drawnFor: (g) => g.isOperator,
    queryKeys: () => [["ops-dashboard"]],
  },
  {
    id: "recent-orders",
    title: "Recent orders",
    description: "The latest orders",
    band: "full",
    component: RecentOrdersSlot,
    // A CUSTOMER reads its own orders through the same list; the staff tile gate is for staff (A10).
    mayUse: (p) => p.role === "CUSTOMER" || tileMayUse(p, "recent-orders"),
    queryKeys: () => [ordersKey(RECENT_ORDERS_PARAMS)],
    drawnFor: (g) => g.readsBusinessData && !g.invoicesOnly,
  },
];

/**
 * What the slot for `id` shows. An ungated tile (key figures) always shows; a gated one waits for the groups (skeleton),
 * says so when the read failed, and otherwise follows the widget's `mayUse`. The page also asks this for the key figures and
 * for its wrappers, so a panel, its figure and its wrapper never disagree.
 */
export function tileState(
  id: string,
  principal: SurfacePrincipal,
  permsState: PermsState = "known",
): TileState {
  const widget = DASHBOARD_WIDGETS.find((w) => w.id === id);
  if (!widget) return "hide";
  // The Operations widget has no source row of its own: its four figures do, so it waits on the groups like a gated tile.
  if (!(id in DASHBOARD_TILE_SOURCES) && id !== "ops-figures") {
    return widget.mayUse(principal) ? "show" : "hide";
  }
  if (permsState === "loading") return "loading";
  if (permsState === "failed") return "failed";
  return widget.mayUse(principal) ? "show" : "hide";
}

/**
 * Is the widget drawn at all: its role and add-on rule holds and its tile is not hidden (loading and failed still draw: they
 * show a skeleton or one line). The one answer the page, the data hooks and the wrappers share.
 */
export function widgetDrawn(
  id: string,
  gate: DashboardGateCtx,
  principal: SurfacePrincipal,
  permsState: PermsState = "known",
): boolean {
  const widget = DASHBOARD_WIDGETS.find((w) => w.id === id);
  if (!widget) return false;
  if (widget.drawnFor && !widget.drawnFor(gate)) return false;
  return tileState(id, principal, permsState) !== "hide";
}

/**
 * A slot held while the saved layout is still unknown: the widget's own loading render (its own skeleton and its own
 * height), with every read off (`ready` false, every loading flag on), so nothing is fetched and nothing shifts when the
 * real widget takes its place.
 */
export function ReservedWidgetSlot({ id, ctx }: { id: string; ctx: DashboardWidgetCtx }) {
  const widget = DASHBOARD_WIDGETS.find((w) => w.id === id);
  if (!widget) return null;
  const waiting = {
    ...ctx,
    ordersLoading: true,
    runsLoading: true,
    driversLoading: true,
    financeLoading: true,
    overdueLoading: true,
    lowStockLoading: true,
    // no plan caps read yet: no shipping cards (they read), but a shipping account keeps their three slots
    capsLoading: true,
    reserveShipSlots: ctx.reserveShipSlots || ctx.shippingAccount,
  };
  const Component = widget.component;
  return (
    <div data-testid="widget-reserved" data-reserved={id} aria-busy="true">
      <Component ctx={waiting} ready={false} />
    </div>
  );
}

/** The #5246 line: the operator's groups could not be read, so `what` is not drawn. Shared with the Add widgets sheet. */
export function TileAccessFailed({ what }: { what: string }) {
  return (
    <p
      role="status"
      data-testid="tile-access-unknown"
      className="rounded-lg border border-surface-border bg-white px-5 py-3.5 text-sm text-navy/70 shadow-card"
    >
      Couldn&apos;t load {what}: access check failed.
    </p>
  );
}

/** Renders one widget from the table. The page decides WHERE and WHEN (its role gates stay put). */
export function DashboardWidgetSlot({
  id,
  ctx,
  principal,
  permsState = "known",
}: {
  /** A string, not the union: an id the table does not know renders nothing. */
  id: string;
  ctx: DashboardWidgetCtx;
  principal: SurfacePrincipal;
  permsState?: PermsState;
}) {
  const widget = DASHBOARD_WIDGETS.find((w) => w.id === id);
  if (!widget) return null;
  const state = tileState(id, principal, permsState);
  if (state === "hide") return null;
  if (state === "failed") {
    return <TileAccessFailed what={widget.title} />;
  }
  const Component = widget.component;
  const wctx = state === "loading" ? { ...ctx, ...widget.loadingPatch } : ctx;
  return (
    <WidgetFrame
      title={widget.title}
      busy={state === "loading"}
      onRetry={widget.retry ? () => widget.retry?.(ctx) : undefined}
      minH={widget.minH}
      queryKeys={widget.queryKeys}
    >
      <Component ctx={wctx} ready={state === "show"} />
    </WidgetFrame>
  );
}
