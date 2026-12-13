"use client";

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
  /** Small text under the figure. It sits outside the fitted figure, so its spaces never stop the fit. */
  note?: React.ReactNode;
}

const MIN_FIGURE_PX = 14;

/**
 * A one-word figure (money) never wraps at its commas and never runs under the icon or past the card:
 * it stays on one line and shrinks to its column only when it is wider than it, down to 14px. Past that
 * it wraps inside the card at 14px. Short figures keep their size; a multi-word value wraps as before.
 */
function useFitFigure() {
  const ref = React.useRef<HTMLParagraphElement>(null);
  React.useLayoutEffect(() => {
    const el = ref.current;
    const box = el?.parentElement;
    if (!el || !box) return;
    el.style.whiteSpace = "";
    el.style.fontSize = "";
    el.style.overflowWrap = "";
    if (/\s/.test(el.textContent ?? "")) return;
    const fit = () => {
      el.style.whiteSpace = "nowrap";
      el.style.fontSize = "";
      el.style.overflowWrap = "";
      if (el.scrollWidth <= el.clientWidth) return;
      const natural = parseFloat(getComputedStyle(el).fontSize);
      const px = Math.floor(((natural * el.clientWidth) / el.scrollWidth) * 10) / 10;
      if (px >= MIN_FIGURE_PX) {
        el.style.fontSize = `${px}px`;
        return;
      }
      el.style.whiteSpace = "";
      el.style.overflowWrap = "anywhere";
      if (natural > MIN_FIGURE_PX) el.style.fontSize = `${MIN_FIGURE_PX}px`;
    };
    fit();
    let live = true;
    document.fonts?.ready.then(() => live && fit());
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(fit);
    ro?.observe(box);
    return () => {
      live = false;
      ro?.disconnect();
    };
  });
  return ref;
}

export const StatCard = React.forwardRef<HTMLDivElement, StatCardProps>(
  ({ className, label, value, icon, trend, trendLabel, stacked, note, ...props }, ref) => {
    const figureRef = useFitFigure();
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
          <p
            ref={figureRef}
            className="text-xl font-semibold tabular-nums tracking-[-0.02em] text-navy"
          >
            {value}
          </p>
          {note != null && (
            <span className="mt-1 block text-xs font-normal tracking-normal text-navy/70">
              {note}
            </span>
          )}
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
            <p
              ref={figureRef}
              className="mt-1.5 text-2xl font-semibold tabular-nums tracking-[-0.02em] text-navy"
            >
              {value}
            </p>
            {note != null && (
              <span className="mt-1 block text-xs font-normal tracking-normal text-navy/70">
                {note}
              </span>
            )}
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
