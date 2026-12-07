import * as React from "react";
import type { DashboardWidgetCtx } from "./ctx";
import { ArAgingSlot } from "./ArAgingWidget";
import { LowStockSlot } from "./LowStockPanel";
import { ModeSwitcherSlot } from "./ModeSwitcher";
import { OverdueInvoicesSlot } from "./OverdueInvoicesPanel";
import { StatCardsSlot } from "./StatCards";

export type DashboardWidgetId =
  "mode-switcher" | "stat-cards" | "ar-aging" | "overdue-invoices" | "low-stock";

export interface DashboardWidget {
  id: DashboardWidgetId;
  title: string;
  component: React.ComponentType<{ ctx: DashboardWidgetCtx }>;
  /** Placeholder (W-1497 PR1): every widget is allowed. The page's own role gates still decide. */
  mayUse: (ctx: DashboardWidgetCtx) => boolean;
}

const always = () => true;

/** Every dashboard widget, in the order the page renders them. */
export const DASHBOARD_WIDGETS: readonly DashboardWidget[] = [
  { id: "mode-switcher", title: "View mode", component: ModeSwitcherSlot, mayUse: always },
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
}: {
  id: DashboardWidgetId;
  ctx: DashboardWidgetCtx;
}) {
  const widget = DASHBOARD_WIDGETS.find((w) => w.id === id);
  if (!widget || !widget.mayUse(ctx)) return null;
  const Component = widget.component;
  return <Component ctx={ctx} />;
}
