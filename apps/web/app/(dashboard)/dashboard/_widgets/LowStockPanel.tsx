import * as React from "react";
import Link from "next/link";
import { ArrowRight, CheckCircle2 } from "lucide-react";
import { Badge, cn } from "@routeflow/ui/web";
import { lowStockThreshold } from "@routeflow/types";
import { unitsLabel } from "@/lib/stock-label";
import { LOW_STOCK_MIN_H, PanelLoadError, fmt } from "./shared";
import type { DashboardWidgetCtx } from "./ctx";

// ─── Low Stock Panel ─────────────────────────────────────────────────────────

export interface Product {
  id: string;
  name: string;
  /** PIECES (system-wide stock unit) — label via `unitsLabel`, never next to `unit`. */
  currentStock?: number | null;
  /** The product's reorder point (the list sends it): the low-stock threshold is `lowStockThreshold(reorderPoint)`. */
  reorderPoint?: number | null;
  unit?: string;
  unitsPerBox?: number | null;
}

export function LowStockPanel({
  products,
  total,
  isLoading,
  failed = false,
  onRetry,
}: {
  products: Product[];
  total: number;
  isLoading: boolean;
  /** The request failed and there is no earlier good answer to show. */
  failed?: boolean;
  onRetry?: () => void;
}) {
  if (isLoading) {
    return (
      <div
        key="skeleton"
        data-testid="list-skeleton"
        className={cn(
          "overflow-hidden rounded-lg border border-surface-border bg-white shadow-card",
          LOW_STOCK_MIN_H,
        )}
      >
        <div className="border-b border-surface-border px-5 py-3.5">
          <div className="h-4 w-32 animate-pulse rounded bg-navy/10" />
        </div>
        <div className="p-5">
          <div className="h-10 animate-pulse rounded bg-navy/10" />
        </div>
      </div>
    );
  }

  return (
    <div
      key="loaded"
      className={cn(
        "overflow-hidden rounded-lg border border-surface-border bg-white shadow-card",
        LOW_STOCK_MIN_H,
      )}
    >
      <div className="flex items-center justify-between border-b border-surface-border px-5 py-3.5">
        <div className="flex items-center gap-2">
          <h3 className="text-base font-semibold text-navy">Low stock</h3>
          {total > 0 && <Badge variant="warning" label={fmt(total)} />}
        </div>
        <Link
          href="/products?lowStock=true"
          className="flex items-center gap-1 text-xs font-medium text-brand-500 hover:underline"
        >
          Inventory <ArrowRight className="h-3 w-3" />
        </Link>
      </div>

      {failed ? (
        <PanelLoadError
          message="Couldn't load low stock items"
          onRetry={onRetry ?? (() => undefined)}
        />
      ) : products.length === 0 ? (
        <div className="flex items-center gap-3 px-5 py-5">
          <CheckCircle2 className="h-5 w-5 shrink-0 text-success" />
          <p className="text-sm font-semibold text-success">All stock levels healthy</p>
        </div>
      ) : (
        <ul className="divide-y divide-surface-border">
          {products.map((p) => {
            const stockUnset = p.currentStock == null;
            const qty = p.currentStock ?? 0;
            const threshold = lowStockThreshold(p.reorderPoint);
            const pct =
              stockUnset || threshold <= 0
                ? 0
                : Math.min(100, Math.max(0, (qty / (threshold * 2)) * 100));
            return (
              <li key={p.id} className="px-5 py-3">
                <p className="truncate text-sm font-semibold text-navy">{p.name}</p>
                <div className="mt-1 flex items-center justify-between text-xs text-navy/70">
                  <span
                    className={cn(
                      "font-medium",
                      stockUnset ? "text-navy/70" : qty === 0 ? "text-danger" : "text-warning",
                    )}
                  >
                    {stockUnset ? "Not set" : unitsLabel(qty, p.unitsPerBox, p.unit ?? "units")}
                  </span>
                  {!stockUnset && (
                    <span className="mono text-navy/70">
                      {qty}/{threshold}
                    </span>
                  )}
                </div>
                <div className="mt-1.5 h-[5px] w-full overflow-hidden rounded-full bg-sunken">
                  <div
                    className={cn(
                      "h-full rounded-full transition-all",
                      stockUnset ? "bg-navy/20" : qty === 0 ? "bg-danger" : "bg-warning",
                    )}
                    style={{ width: stockUnset ? "100%" : `${pct}%` }}
                  />
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

export function LowStockSlot({ ctx }: { ctx: DashboardWidgetCtx }) {
  return (
    <LowStockPanel
      products={ctx.lowStockProducts}
      total={ctx.lowStockTotal ?? 0}
      isLoading={ctx.lowStockLoading}
      failed={ctx.lowStockFailed}
      onRetry={ctx.onRetryLowStock}
    />
  );
}
