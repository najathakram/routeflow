import * as React from "react";
import Link from "next/link";
import { ArrowRight } from "lucide-react";
import { cn } from "@routeflow/ui/web";
import { usePlanFlag } from "@/lib/api/plan-flags";
import { arAgingLink } from "@/lib/plan-gated-nav";
import { AR_AGING_MIN_H, PanelLoadError, fmtMoney } from "./shared";
import type { DashboardWidgetCtx } from "./ctx";

export interface AgingData {
  total: number;
  current: number;
  days1_30: number;
  days31_60: number;
  days61_90: number;
  days90plus: number;
}

export function ArAgingWidget({ aging }: { aging: AgingData }) {
  const arLink = arAgingLink(usePlanFlag("flag.reports"), "dashboard");
  const num = (v: unknown) => {
    const n = Number(v ?? 0);
    return Number.isFinite(n) ? n : 0;
  };
  const totalValue = num(aging.total);
  const total = totalValue || 1;
  const buckets = [
    { label: "Current", value: num(aging.current), color: "bg-success", textColor: "text-success" },
    { label: "1–30d", value: num(aging.days1_30), color: "bg-warning", textColor: "text-warning" },
    {
      label: "31–60d",
      value: num(aging.days31_60),
      color: "bg-orange-400",
      textColor: "text-orange-500",
    },
    { label: "61–90d", value: num(aging.days61_90), color: "bg-danger", textColor: "text-danger" },
    {
      label: "90d+",
      value: num(aging.days90plus),
      color: "bg-danger/80",
      textColor: "text-danger",
    },
  ].filter((b) => b.value > 0);

  return (
    <div
      className={cn(
        "overflow-hidden rounded-lg border border-surface-border bg-white shadow-card",
        AR_AGING_MIN_H,
      )}
    >
      <div className="flex items-center justify-between border-b border-surface-border px-5 py-3.5">
        <h3 className="text-base font-semibold text-navy">AR aging</h3>
        {arLink && (
          <Link
            href={arLink.href}
            className="flex items-center gap-1 text-xs font-medium text-brand-500 hover:underline"
          >
            {arLink.label} <ArrowRight className="h-3 w-3" />
          </Link>
        )}
      </div>

      <div className="p-5 space-y-4">
        {/* Total */}
        <div className="flex items-baseline gap-2">
          <span className="money text-2xl text-navy">
            $
            {totalValue.toLocaleString("en-US", {
              minimumFractionDigits: 2,
              maximumFractionDigits: 2,
            })}
          </span>
          <span className="text-xs text-navy/70">total outstanding</span>
        </div>

        {/* Stacked bar */}
        <div className="flex h-3.5 w-full overflow-hidden rounded-full bg-sunken">
          {buckets.map((b) => (
            <div
              key={b.label}
              className={cn("h-full transition-all", b.color)}
              style={{ width: `${(b.value / total) * 100}%` }}
            />
          ))}
        </div>

        {/* Legend */}
        <div className="grid grid-cols-3 gap-x-4 gap-y-2.5">
          {buckets.map((b) => (
            <div key={b.label} className="flex flex-col gap-0.5">
              <span className={cn("h-2.5 w-2.5 rounded-[3px]", b.color)} />
              <p className="text-[11.5px] text-navy/70 truncate">{b.label}</p>
              <p className="money text-xs text-navy">{fmtMoney(b.value)}</p>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

/** The AR aging slot: its loading placeholder, the widget, or nothing when there is no aging data. */
export function ArAgingSlot({ ctx }: { ctx: DashboardWidgetCtx }) {
  return ctx.financeLoading ? (
    <div
      key="ar-skeleton"
      data-testid="list-skeleton"
      className={cn(
        "animate-pulse rounded-lg border border-surface-border bg-white p-5",
        AR_AGING_MIN_H,
      )}
    >
      <div className="h-4 w-24 rounded bg-navy/10 mb-4" />
      <div className="h-24 rounded bg-navy/10" />
    </div>
  ) : ctx.financeFailed ? (
    <div className={cn("rounded-lg border border-surface-border bg-white", AR_AGING_MIN_H)}>
      <PanelLoadError message="Couldn't load AR aging." onRetry={ctx.onRetryFinance} />
    </div>
  ) : ctx.arAging ? (
    <ArAgingWidget aging={ctx.arAging} />
  ) : null;
}
