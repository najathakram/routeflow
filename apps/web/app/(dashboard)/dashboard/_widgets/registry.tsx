import * as React from "react";
import type { SurfacePrincipal } from "@routeflow/types";
import type { DashboardWidgetCtx } from "./ctx";
import { ArAgingSlot } from "./ArAgingWidget";
import { LowStockSlot } from "./LowStockPanel";
import { OverdueInvoicesSlot } from "./OverdueInvoicesPanel";
import { StatCardsSlot } from "./StatCards";

export type DashboardWidgetId =
  "mode-switcher" | "stat-cards" | "ar-aging" | "overdue-invoices" | "low-stock";

export interface DashboardWidget {
  id: DashboardWidgetId;
  title: string;
  component: React.ComponentType<{ ctx: DashboardWidgetCtx }>;
  /** Placeholder (W-1497 PR1): every widget is allowed. The page's own role gates still decide. */
  mayUse: (principal: SurfacePrincipal) => boolean;
}

const always = () => true;

/** Every dashboard widget, in the order the page renders them. */
export const DASHBOARD_WIDGETS: readonly DashboardWidget[] = [
  { id: "stat-cards", title: "Key figures", component: StatCardsSlot, mayUse: always },
  { id: "ar-aging", title: "AR aging", component: ArAgingSlot, mayUse: always },
  {
    id: "overdue-invoices",
    title: "Overdue invoices",
    component: OverdueInvoicesSlot,
    mayUse: always,
  },
  { id: "low-stock", title: "Low stock", component: LowStockSlot, mayUse: always },
];

/** Renders one widget from the table. The page decides WHERE and WHEN (its role gates stay put). */
export function DashboardWidgetSlot({
  id,
  ctx,
  principal,
}: {
  /** A string, not the union: an id the table does not know renders nothing. */
  id: string;
  ctx: DashboardWidgetCtx;
  principal: SurfacePrincipal;
}) {
  const widget = DASHBOARD_WIDGETS.find((w) => w.id === id);
  if (!widget || !widget.mayUse(principal)) return null;
  const Component = widget.component;
  return <Component ctx={ctx} />;
}
