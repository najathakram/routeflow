import * as React from "react";
import {
  DASHBOARD_TILE_SOURCES,
  tileMayUse,
  type DashboardLayoutWidgetId,
  type SurfacePrincipal,
} from "@routeflow/types";
import type { DashboardWidgetCtx } from "./ctx";
import { ArAgingSlot } from "./ArAgingWidget";
import { LowStockSlot } from "./LowStockPanel";
import { OverdueInvoicesSlot } from "./OverdueInvoicesPanel";
import { StatCardsSlot } from "./StatCards";

/** The ids come from the shared list (packages/types/api/dashboard-layout.ts); a test pins the rows below to it. */
export type DashboardWidgetId = DashboardLayoutWidgetId;

/** Where the operator's denied groups stand: read and known, still loading, or the read failed. */
export type PermsState = "known" | "loading" | "failed";

/** What a slot shows: the tile, nothing, its own skeleton (groups loading), or one "could not check" line. */
export type TileState = "show" | "hide" | "loading" | "failed";

export interface DashboardWidget {
  id: DashboardWidgetId;
  title: string;
  component: React.ComponentType<{ ctx: DashboardWidgetCtx }>;
  /**
   * May this principal see the tile (W-1497 PR2)? Every row asks `tileMayUse`, the one gate: a gated tile follows the pinned
   * permission of the endpoint it reads (DASHBOARD_TILE_SOURCES), not the page it links to. The page's own role gates
   * still decide WHERE and WHEN. Server permissions only log today, so the dashboard follows the pinned permission ahead
   * of enforcement.
   */
  mayUse: (principal: SurfacePrincipal) => boolean;
  /** The loading flag the tile's own skeleton reads; set while the operator's groups are unknown, so the space is reserved. */
  loadingPatch?: Partial<DashboardWidgetCtx>;
}

/** Every dashboard widget, in the order the page renders them. */
export const DASHBOARD_WIDGETS: readonly DashboardWidget[] = [
  {
    id: "stat-cards",
    title: "Key figures",
    component: StatCardsSlot,
    mayUse: (p) => tileMayUse(p, "stat-cards"),
  },
  {
    id: "ar-aging",
    title: "AR aging",
    component: ArAgingSlot,
    mayUse: (p) => tileMayUse(p, "ar-aging"),
    loadingPatch: { financeLoading: true },
  },
  {
    id: "overdue-invoices",
    title: "Overdue invoices",
    component: OverdueInvoicesSlot,
    mayUse: (p) => tileMayUse(p, "overdue-invoices"),
    loadingPatch: { overdueLoading: true },
  },
  {
    id: "low-stock",
    title: "Low stock",
    component: LowStockSlot,
    mayUse: (p) => tileMayUse(p, "low-stock"),
    loadingPatch: { lowStockLoading: true },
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
  if (!(id in DASHBOARD_TILE_SOURCES)) return widget.mayUse(principal) ? "show" : "hide";
  if (permsState === "loading") return "loading";
  if (permsState === "failed") return "failed";
  return widget.mayUse(principal) ? "show" : "hide";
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
    return (
      <p
        role="status"
        data-testid="tile-access-unknown"
        className="rounded-lg border border-surface-border bg-white px-5 py-3.5 text-sm text-navy/70 shadow-card"
      >
        Couldn&apos;t load {widget.title}: access check failed.
      </p>
    );
  }
  const Component = widget.component;
  return <Component ctx={state === "loading" ? { ...ctx, ...widget.loadingPatch } : ctx} />;
}
