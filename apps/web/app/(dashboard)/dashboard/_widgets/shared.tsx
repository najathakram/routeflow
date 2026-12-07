import * as React from "react";
import { AlertTriangle } from "lucide-react";
import { Button, cn } from "@routeflow/ui/web";

export function fmt(n: number): string {
  return n.toLocaleString("en-US", { minimumFractionDigits: 0, maximumFractionDigits: 0 });
}

export function fmtMoney(n: number | null | undefined): string {
  const v = Number(n ?? 0);
  if (!Number.isFinite(v)) return "$0";
  if (v >= 1_000_000) return `$${(v / 1_000_000).toFixed(1)}M`;
  if (v >= 1_000) return `$${(v / 1_000).toFixed(1)}k`;
  return `$${v.toFixed(0)}`;
}

/** Shared by StatSkeleton and every loaded StatCard so a swap never changes the grid row height. */
export const STAT_CARD_MIN_H = "min-h-[104px]";
export const OVERDUE_PANEL_MIN_H = "min-h-[176px]";
export const AR_AGING_MIN_H = "min-h-[226px]";
export const LOW_STOCK_MIN_H = "min-h-[127px]";

export function StatSkeleton({ testId = "stat-skeleton" }: { testId?: string }) {
  return (
    <div
      data-testid={testId}
      className={cn(
        "animate-pulse rounded-card border border-line bg-paper p-4 shadow-card",
        STAT_CARD_MIN_H,
      )}
    >
      <div className="mb-3 h-4 w-24 rounded bg-navy/10" />
      <div className="h-8 w-16 rounded bg-navy/10" />
    </div>
  );
}
/** An unknown KPI (failed or unanswered request) reads "—", never a zero that looks like data. */
export const UNKNOWN_KPI = "—";

/**
 * Layout for a KPI tile (CSS only; the shared StatCard is untouched): the label wraps instead of
 * truncating and the value is a size smaller on phones and may break rather than run under the icon.
 */
export const KPI_TILE =
  "min-w-0 [&_p:first-child]:whitespace-normal [&_p:first-child]:overflow-visible [&_p:first-child]:leading-tight [&_p:nth-child(2)]:text-xl sm:[&_p:nth-child(2)]:text-2xl [&_p:nth-child(2)]:break-words";

/** A panel whose OWN request failed: fixed copy and a retry, never the good-news empty state. */
export function PanelLoadError({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div className="flex items-center justify-between gap-3 px-5 py-5" role="alert">
      <div className="flex items-center gap-3">
        <AlertTriangle className="h-5 w-5 shrink-0 text-warning" />
        <p className="text-sm font-semibold text-navy">{message}</p>
      </div>
      <Button size="sm" variant="secondary" onClick={onRetry}>
        Retry
      </Button>
    </div>
  );
}

/** Exact server total for a count-only list query; null while loading, failed or unknown (never 0). */
export function shipCount(q: { data?: { meta?: { total?: number } } }): number | null {
  const n = q.data?.meta?.total;
  return typeof n === "number" && Number.isFinite(n) ? n : null;
}
