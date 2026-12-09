import * as React from "react";
import { AlertTriangle, CheckCircle2, Clock } from "lucide-react";
import { Badge, Button, cn } from "@routeflow/ui/web";
import { useOrders } from "@/lib/api/orders";
import type { DashboardWidgetCtx } from "./ctx";
import { PanelLoadError } from "./shared";
import { POLL, URGENT_ORDERS_PARAMS } from "./use-dashboard-queries";

/** Loading placeholders reserve the loaded (empty-state) height of each list region (PKG-8). */
const URGENT_MIN_H = "min-h-[86px]";

function timeAgo(dateStr: string): string {
  const diff = Date.now() - new Date(dateStr).getTime();
  const minutes = Math.floor(diff / 60000);
  if (minutes < 60) return `${minutes}m ago`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m > 0 ? `${h}h ${m}m ago` : `${h}h ago`;
}

/** Urgent orders alert panel (operator only): the five newest urgent orders, or "All clear". */
export function UrgentOrdersSlot({ ready }: { ctx: DashboardWidgetCtx; ready: boolean }) {
  const { data, isLoading, isError, isFetching, errorUpdateCount, refetch } = useOrders(
    URGENT_ORDERS_PARAMS,
    {
      ...POLL,
      enabled: ready,
    },
  );
  const urgentOrders = data?.data ?? [];
  // A Retry refetch drops isError (the query goes pending), so a past failure keeps the line up.
  const failed = !data && (isError || errorUpdateCount > 0);
  if (!ready || (isLoading && !failed)) {
    return (
      <div
        key="urgent-skeleton"
        data-testid="list-skeleton"
        className={cn(
          "animate-pulse rounded-lg border border-surface-border bg-white p-5",
          URGENT_MIN_H,
        )}
      >
        <div className="h-4 w-48 rounded bg-navy/10" />
      </div>
    );
  }
  if (failed) {
    return (
      <div
        key="urgent-failed"
        className={cn("rounded-lg border border-surface-border bg-white", URGENT_MIN_H)}
      >
        <PanelLoadError
          message="Couldn't load urgent orders."
          onRetry={() => void refetch()}
          busy={isFetching}
        />
      </div>
    );
  }
  if (urgentOrders.length === 0) {
    return (
      <div
        key="urgent-clear"
        className={cn(
          "flex items-center gap-3 rounded-lg border border-success/30 bg-success-bg px-5 py-5 shadow-card",
          URGENT_MIN_H,
        )}
      >
        <CheckCircle2 className="h-5 w-5 shrink-0 text-success" />
        <div>
          <p className="text-sm font-semibold text-success">All clear</p>
          <p className="mt-0.5 text-xs text-success/70">No urgent orders at this time.</p>
        </div>
      </div>
    );
  }
  return (
    <div
      key="urgent-list"
      className="overflow-hidden rounded-lg border border-danger/40 bg-danger-bg/40 shadow-card"
    >
      <div className="flex items-center justify-between border-b border-danger/30 px-5 py-3.5">
        <h3 className="flex items-center gap-2 text-base font-semibold text-[#B91C1C]">
          <AlertTriangle className="h-4 w-4 shrink-0" />
          Urgent orders
        </h3>
        <Badge variant="danger" label={`${urgentOrders.length} open`} />
      </div>
      <ul className="divide-y divide-danger/20">
        {urgentOrders.map((order) => (
          <li key={order.id} className="flex items-center gap-4 px-5 py-3">
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm font-semibold text-navy">
                {order.customer?.businessName ?? "Unknown Customer"}
              </p>
              <p className="mt-0.5 flex items-center gap-1 text-xs text-navy/70">
                <Clock className="h-3 w-3" />
                {order.lineItems?.length ?? 0}{" "}
                {(order.lineItems?.length ?? 0) === 1 ? "item" : "items"} &middot; placed{" "}
                {timeAgo(order.createdAt)}
              </p>
            </div>
            <Button variant="secondary" size="sm" href={`/orders/${order.id}`}>
              View order
            </Button>
          </li>
        ))}
      </ul>
    </div>
  );
}
