import * as React from "react";
import Link from "next/link";
import { cn } from "@routeflow/ui/web";
import { useOrderStatusLabel } from "@/components/OrderStatusBadge";
import { UNKNOWN_KPI } from "./shared";
import type { DashboardWidgetCtx } from "./ctx";
import {
  PIPELINE_STATUSES,
  useOrderStatusCounts,
  type PipelineStatus,
} from "./use-dashboard-queries";

// One tile per placed-order status, rendered in ORDER_STATUS_VALUES order. The Record is exhaustive, so a new
// server status is a compile error here, not a silently missing tile (SA-1049 R1). `tenantLabel` tiles take the
// workspace's own wording (useOrderStatusLabel).
const PIPELINE_TILES: Record<
  PipelineStatus,
  { label: string; color: string; bg: string; tenantLabel?: boolean }
> = {
  PENDING: { label: "Pending", color: "text-warning", bg: "bg-warning-bg" },
  CONFIRMED: { label: "Confirmed", color: "text-brand-600", bg: "bg-brand-50" },
  OUT_FOR_DELIVERY: {
    label: "Out for delivery",
    color: "text-blue-600",
    bg: "bg-blue-50",
    tenantLabel: true,
  },
  PARTIALLY_DELIVERED: {
    label: "Partly delivered",
    color: "text-warning",
    bg: "bg-warning-bg",
    tenantLabel: true,
  },
  DELIVERED: { label: "Delivered", color: "text-success", bg: "bg-success-bg" },
  CANCELLED: { label: "Cancelled", color: "text-navy/70", bg: "" },
};

/** Order pipeline strip (operator only): one count per placed-order status, each a link to that status's list. */
export function OrderPipelineSlot({ ready }: { ctx: DashboardWidgetCtx; ready: boolean }) {
  const statusLabel = useOrderStatusLabel();
  const { counts, loading } = useOrderStatusCounts({ enabled: ready, terminal: true });
  const ordersLoading = !ready || loading;
  return (
    <div
      key={ordersLoading ? "pipeline-skeleton" : "pipeline-strip"}
      data-testid={ordersLoading ? "pipeline-skeleton" : "pipeline-strip"}
      aria-busy={ordersLoading}
      aria-hidden={ordersLoading ? true : undefined}
      className={cn(
        "overflow-hidden rounded-lg border border-surface-border bg-white shadow-card",
        ordersLoading && "animate-pulse [&_span]:invisible",
      )}
    >
      {/* W-1016: three by two on a phone (no inner scroll, so no tile starts half-hidden), six across from sm up */}
      <div className="grid grid-cols-3 sm:grid-cols-6">
        {PIPELINE_STATUSES.map((key) => {
          const tile = PIPELINE_TILES[key];
          const { color, bg } = tile;
          const label = tile.tenantLabel ? statusLabel(key, tile.label) : tile.label;
          return (
            <Link
              key={key}
              href={`/orders?status=${key}`}
              tabIndex={ordersLoading ? -1 : undefined}
              className={cn(
                "flex flex-col gap-1 border-surface-border px-3 py-[13px] transition-colors hover:bg-surface-raised sm:whitespace-nowrap sm:px-[18px]",
                "max-sm:[&:not(:nth-child(3n+1))]:border-l max-sm:[&:nth-child(n+4)]:border-t sm:[&:not(:first-child)]:border-l",
                bg && (counts[key] ?? 0) > 0 && bg,
              )}
            >
              <span
                className={cn(
                  "text-xl font-semibold tabular-nums",
                  (counts[key] ?? 0) > 0 ? color : "text-navy/20",
                )}
              >
                {counts[key] ?? UNKNOWN_KPI}
              </span>
              <span className="text-[11.5px] font-semibold text-navy/70">{label}</span>
              {(key === "DELIVERED" || key === "CANCELLED") && (
                <span className="-mt-0.5 text-[10.5px] font-medium text-navy/50">all time</span>
              )}
            </Link>
          );
        })}
      </div>
    </div>
  );
}
