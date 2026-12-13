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
/** The icon (h-10 w-10) and the gap (gap-4) the default layout takes from the figure's column. */
const ICON_COLUMN_PX = 56;

/**
 * A one-word figure (money) never runs under the icon or past the card. It shrinks to its column down
 * to 14px; if 14px does not fit beside the icon it moves to the card's full width (decided from the card's
 * own width, so it cannot flip-flop); past that it breaks only after a comma, never between digits.
 * Short figures keep their size; a multi-word value wraps as before.
 */
function useFitFigure(canMove: boolean) {
  const ref = React.useRef<HTMLParagraphElement>(null);
  const [wide, setWide] = React.useState(false);
  // Runs after every render on purpose (the value may change); setWide bails out when nothing changed.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  React.useLayoutEffect(() => {
    const el = ref.current;
    const box = el?.parentElement;
    if (!el || !box) return;
    el.style.whiteSpace = "";
    el.style.fontSize = "";
    if (/\s/.test(el.textContent ?? "")) return setWide(false);
    const fit = () => {
      el.style.whiteSpace = "nowrap";
      el.style.fontSize = "";
      const natural = parseFloat(getComputedStyle(el).fontSize);
      el.style.width = "max-content";
      const need = el.getBoundingClientRect().width;
      el.style.width = "";
      const card = el.closest("[data-stat-card]");
      if (canMove && card) {
        const cs = getComputedStyle(card);
        const inner =
          card.getBoundingClientRect().width -
          ["paddingLeft", "paddingRight", "borderLeftWidth", "borderRightWidth"].reduce(
            (sum, k) => sum + parseFloat(cs[k as "paddingLeft"]),
            0,
          );
        setWide((need / natural) * MIN_FIGURE_PX > inner - ICON_COLUMN_PX);
      } else setWide(false);
      const room = el.getBoundingClientRect().width;
      if (need <= room) return;
      const px = Math.floor((room / (need / natural)) * 10) / 10;
      if (px >= MIN_FIGURE_PX) {
        el.style.fontSize = `${px}px`;
        return;
      }
      el.style.whiteSpace = "";
      if (natural > MIN_FIGURE_PX) el.style.fontSize = `${MIN_FIGURE_PX}px`;
    };
    fit();
    let live = true;
    let frame = 0;
    document.fonts?.ready.then(() => live && fit());
    const ro =
      typeof ResizeObserver === "undefined"
        ? null
        : new ResizeObserver(() => {
            cancelAnimationFrame(frame);
            frame = requestAnimationFrame(fit);
          });
    ro?.observe(box);
    return () => {
      live = false;
      cancelAnimationFrame(frame);
      ro?.disconnect();
    };
  });
  return [ref, wide] as const;
}

/** Money breaks only after a comma: a <wbr> there, and no other break point inside the figure. */
const breakAfterCommas = (v: React.ReactNode) =>
  typeof v === "string" && !/\s/.test(v)
    ? v.split(/(?<=,)/).map((part, i) => (
        <React.Fragment key={i}>
          {i > 0 && <wbr />}
          {part}
        </React.Fragment>
      ))
    : v;

export const StatCard = React.forwardRef<HTMLDivElement, StatCardProps>(
  ({ className, label, value, icon, trend, trendLabel, stacked, note, ...props }, ref) => {
    const [figureRef, wide] = useFitFigure(!!icon && !stacked);
    const isPositive = trend !== undefined && trend > 0;
    const isNeutral = trend === 0;

    const shown = breakAfterCommas(value);
    const noteEl = note != null && (
      <span className="mt-1 block text-xs font-normal tabular-nums tracking-normal text-navy/70">
        {note}
      </span>
    );
    const trendEl = trend !== undefined && (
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
    );

    if (stacked || wide) {
      return (
        <div
          ref={ref}
          data-stat-card=""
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
            {shown}
          </p>
          {noteEl}
          {trendEl}
        </div>
      );
    }

    return (
      <div
        ref={ref}
        data-stat-card=""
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
              {shown}
            </p>
            {noteEl}
            {trendEl}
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
