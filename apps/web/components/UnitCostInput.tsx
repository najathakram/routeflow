"use client";

import * as React from "react";
import { cn, Select } from "@routeflow/ui/web";
import { roundMoney } from "@routeflow/pricing";
import { formatMoney } from "@/lib/format";
import {
  costReadings,
  needsAnswer,
  pieceCostOf,
  pieceMoney,
  sizeMoved,
  sizeOf,
  typedFor,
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
  onChange: (next: CostEntry) => void;
  /** The person tapped one of the two readings. */
  onAnswer: (next: CostEntry) => void;
  busy?: boolean;
  className?: string;
} & Pick<React.InputHTMLAttributes<HTMLInputElement>, "required" | "autoFocus" | "placeholder">) {
  const id = React.useId();
  const size = sizeOf(entry, sizes);
  const text = label(wordOf(size));
  const { figure, now, factor } = entry;
  const moved = !entry.ask && sizeMoved(entry, sizes);
  const pack = sizes.find((s) => s.ref === "pack") ?? size;
  const typed = pieceMoney(Number(figure));
  const reading = (e: CostEntry, i: number) => {
    const s = sizeOf(e, sizes);
    const piece = `${pieceMoney(pieceCostOf(e, sizes))} per piece`;
    if (moved && i === 0) return `${typed} for ${factor} pieces, as you entered it (${piece})`;
    const each = `${pieceMoney(Number(e.figure))} per ${wordOf(s)}`;
    if (moved) return s.factor === 1 ? each : `${each} of ${s.factor} (${piece})`;
    const box = formatMoney(roundMoney(pieceCostOf(e, sizes) * pack.factor));
    return `${each} (${s.factor === 1 ? `${box} per ${wordOf(pack)}` : piece})`;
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
            onChange={(e) => onChange(typedFor(e.target.value, size, now))}
            className="h-10 w-full rounded border border-surface-border pl-6 pr-2 text-sm text-navy focus:outline-none focus:ring-2 focus:ring-brand-500"
            {...input}
          />
        </div>
        {sizes.length > 1 && (
          <div className="w-32 shrink-0">
            <Select
              aria-label={`Size for ${text}`}
              value={size.ref}
              onChange={(e) =>
                onChange(typedFor(figure, sizeOf({ figure, per: e.target.value }, sizes), now))
              }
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
            !moved &&
            size.factor > 1 &&
            `Saves as ${pieceMoney(pieceCostOf(entry, sizes))} a piece`}
        </p>
      )}
      {needsAnswer(entry, sizes) && (
        <div
          role="group"
          aria-labelledby={`${id}-ask`}
          className="mt-2 rounded-lg border border-warning/30 bg-warning-bg/50 px-3 py-2.5 text-sm text-navy"
        >
          <p id={`${id}-ask`} role="alert" className="font-medium">
            {moved
              ? `This product's sizes changed while you were typing. What is ${typed} for?`
              : `Is this cost per ${wordOf(pack)} or per piece?`}
          </p>
          <div className="mt-2 flex flex-wrap gap-2">
            {costReadings(entry, sizes).map((next, i) => (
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
                {reading(next, i)}
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
