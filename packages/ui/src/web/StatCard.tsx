import * as React from "react";
import { TrendingUp, TrendingDown, Minus } from "lucide-react";
import { cn } from "./utils";

export interface StatCardProps extends React.HTMLAttributes<HTMLDivElement> {
  label: string;
  value: React.ReactNode;
  icon?: React.ReactNode;
  trend?: number;
  trendLabel?: string;
  /**
   * A figure that must stay on one line (money) gets the card's full width: the label and icon share the top row and
   * the figure sits on its own line below, one text step smaller, so a narrow card never runs it under the icon.
   */
  stacked?: boolean;
}

export const StatCard = React.forwardRef<HTMLDivElement, StatCardProps>(
  ({ className, label, value, icon, trend, trendLabel, stacked, ...props }, ref) => {
    const isPositive = trend !== undefined && trend > 0;
    const isNeutral = trend === 0;

    if (stacked) {
      return (
        <div
          ref={ref}
          className={cn("rounded-card border border-line bg-paper p-4 shadow-card", className)}
          {...props}
        >
          <div className="flex items-start justify-between gap-4">
            <p className="min-w-0 flex-1 truncate text-[11px] font-semibold uppercase tracking-[0.08em] text-ink-500">
              {label}
            </p>
            {icon && (
              <div className="flex h-10 w-10 flex-shrink-0 items-center justify-center rounded-ctl bg-accent-soft text-accent-deep">
                {icon}
              </div>
            )}
          </div>
          <p className="-mt-3 text-xl font-semibold tabular-nums tracking-[-0.02em] text-navy">
            {value}
          </p>
        </div>
      );
    }

    return (
      <div
        ref={ref}
        className={cn("rounded-card border border-line bg-paper p-4 shadow-card", className)}
        {...props}
      >
        <div className="flex items-start justify-between gap-4">
          <div className="min-w-0 flex-1">
            <p className="truncate text-[11px] font-semibold uppercase tracking-[0.08em] text-ink-500">
              {label}
            </p>
            <p className="mt-1.5 text-2xl font-semibold tabular-nums tracking-[-0.02em] text-navy">
              {value}
            </p>
            {trend !== undefined && (
              <div
                className={cn(
                  "mt-2 inline-flex items-center gap-1 text-xs font-medium",
                  isPositive ? "text-success" : isNeutral ? "text-navy/70" : "text-danger",
                )}
              >
                {isPositive ? (
                  <TrendingUp className="h-3.5 w-3.5" />
                ) : isNeutral ? (
                  <Minus className="h-3.5 w-3.5" />
                ) : (
                  <TrendingDown className="h-3.5 w-3.5" />
                )}
                <span>
                  {isPositive ? "+" : ""}
                  {trend}%{trendLabel ? ` ${trendLabel}` : ""}
                </span>
              </div>
            )}
          </div>
          {icon && (
            <div className="flex h-10 w-10 flex-shrink-0 items-center justify-center rounded-ctl bg-accent-soft text-accent-deep">
              {icon}
            </div>
          )}
        </div>
      </div>
    );
  },
);

StatCard.displayName = "StatCard";
