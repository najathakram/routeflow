"use client";

import * as React from "react";
import { cn, Select } from "@routeflow/ui/web";
import { roundMoney } from "@routeflow/pricing";
import { formatMoney } from "@/lib/format";
import {
  costReadings,
  pieceCostOf,
  pieceMoney,
  sizeOf,
  type CostEntry,
  type CostSize,
} from "@/lib/cost-entry";

const wordOf = (s: CostSize) => (s.factor === 1 ? "piece" : s.label.toLowerCase());

/**
 * The one field a person types a cost in (W-3298): the figure, the size it is for (only when the product has more than
 * one), what one piece will cost, and the server's question when the figure looks like the other unit. Every web form
 * that takes a cost uses it; `lib/cost-input.census.test.ts` lists the ones still to move.
 */
export function UnitCostInput({
  label,
  hideLabel,
  sizes,
  entry,
  savedPieceCost,
  onChange,
  onAnswer,
  busy,
  className,
  ...input
}: {
  label: (unitWord: string) => string;
  hideLabel?: boolean;
  sizes: readonly CostSize[];
  entry: CostEntry;
  /** An untouched field saves the stored cost as it is: show that figure, not the rounded one divided again. */
  savedPieceCost?: number | null;
  onChange: (next: CostEntry) => void;
  /** The person tapped one of the two readings. */
  onAnswer: (next: CostEntry) => void;
  busy?: boolean;
  className?: string;
} & Pick<React.InputHTMLAttributes<HTMLInputElement>, "required" | "autoFocus" | "placeholder">) {
  const id = React.useId();
  const size = sizeOf(entry, sizes);
  const text = label(wordOf(size));
  const { figure, resized, ask } = entry;
  const pack = sizes.find((s) => s.ref === "pack") ?? size;
  const reading = (e: CostEntry) => {
    const s = sizeOf(e, sizes);
    const piece = pieceCostOf(e, sizes);
    const other =
      s.factor === 1
        ? `${formatMoney(roundMoney(piece * pack.factor))} per ${wordOf(pack)}`
        : `${pieceMoney(piece)} per piece`;
    return `${pieceMoney(Number(e.figure))} per ${wordOf(s)} (${other})`;
  };
  return (
    <div className={className}>
      <label
        className={hideLabel ? "sr-only" : "mb-1 block text-xs text-navy"}
        htmlFor={`${id}-cost`}
      >
        {text}
      </label>
      <div className="flex items-center gap-2">
        <div className="relative min-w-0 flex-1">
          <span className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-xs text-navy/50">
            $
          </span>
          <input
            id={`${id}-cost`}
            type="number"
            min={0}
            step={0.0001}
            value={figure}
            onChange={(e) => onChange({ figure: e.target.value, per: entry.per, resized })}
            className="h-10 w-full rounded border border-surface-border pl-6 pr-2 text-sm text-navy focus:outline-none focus:ring-2 focus:ring-brand-500"
            {...input}
          />
        </div>
        {sizes.length > 1 && (
          <div className="w-32 shrink-0">
            <Select
              aria-label={`Size for ${text}`}
              value={size.ref}
              onChange={(e) => onChange({ figure, per: e.target.value, resized })}
              options={sizes.map((s) => ({
                value: s.ref,
                label: s.factor === 1 ? s.label : `${s.label} of ${s.factor}`,
              }))}
            />
          </div>
        )}
      </div>
      {sizes.length > 1 && (
        <p className="mt-1 text-xs text-navy/70" data-testid="cost-per-piece" aria-live="polite">
          {figure !== "" &&
            size.factor > 1 &&
            `Saves as ${pieceMoney(savedPieceCost ?? pieceCostOf(entry, sizes))} a piece`}
        </p>
      )}
      {resized?.ref === size.ref && (
        <p role="alert" className="mt-1 text-xs text-navy">
          The size changed while this was open: 1 {size.label.toLowerCase()} is now {size.factor}{" "}
          {size.factor === 1 ? "piece" : "pieces"}. Check the cost, then save again.
        </p>
      )}
      {ask && (
        <div
          role="group"
          aria-labelledby={`${id}-ask`}
          className="mt-2 rounded-lg border border-warning/30 bg-warning-bg/50 px-3 py-2.5 text-sm text-navy"
        >
          <p id={`${id}-ask`} role="alert" className="font-medium">
            Is this cost per {wordOf(pack)} or per piece?
          </p>
          <div className="mt-2 flex flex-wrap gap-2">
            {costReadings(entry, ask, sizes).map((next) => (
              <button
                key={`${next.per}-${next.figure}`}
                type="button"
                disabled={busy}
                onClick={() => onAnswer(next)}
                className={cn(
                  "min-h-[44px] flex-1 basis-52 rounded-lg border border-brand-300 bg-white px-3 py-2 text-sm font-medium text-brand-600 transition-colors hover:bg-brand-50",
                  busy && "opacity-50",
                )}
              >
                {reading(next)}
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
