"use client";

import * as React from "react";
import { cn, Select } from "@routeflow/ui/web";
import { roundMoney } from "@routeflow/pricing";
import { formatMoney } from "@/lib/format";
import {
  costReadings,
  isStored,
  pieceCostOf,
  pieceMoney,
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
  /** The person chose one of the two readings. The question stays where it is; nothing moves under the next tap. */
  onAnswer: (next: CostEntry) => void;
  busy?: boolean;
  className?: string;
} & Pick<React.InputHTMLAttributes<HTMLInputElement>, "required" | "autoFocus" | "placeholder">) {
  const id = React.useId();
  const size = sizeOf(entry, sizes);
  const text = label(wordOf(size));
  const { figure, ask, answer } = entry;
  const saved = isStored(entry, sizes);
  const sent = answer ?? entry;
  const pieces = sent.factor ?? size.factor;
  const packWord = sizes.find((s) => s.ref === "pack")?.label.toLowerCase() ?? "box";
  const reading = (e: CostEntry, pack: number) => {
    const piece = pieceCostOf(e, sizes);
    const typed = pieceMoney(Number(e.figure));
    return e.factor === 1
      ? `${typed} per piece (${formatMoney(roundMoney(piece * pack))} per ${packWord})`
      : `${typed} per ${packWord} (${pieceMoney(piece)} per piece)`;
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
            readOnly={busy}
            onChange={(e) => onChange(typedFor(e.target.value, size))}
            className="h-10 w-full rounded border border-surface-border pl-6 pr-2 text-sm text-navy focus:outline-none focus:ring-2 focus:ring-brand-500"
            {...input}
          />
        </div>
        {sizes.length > 1 && (
          <div className="w-32 shrink-0">
            <Select
              aria-label={`Size for ${text}`}
              value={size.ref}
              disabled={busy}
              onChange={(e) =>
                onChange(typedFor(figure, sizeOf({ figure, per: e.target.value }, sizes)))
              }
              options={sizes.map((s) => ({
                value: s.ref,
                label: s.factor === 1 ? s.label : `${s.label} of ${s.factor}`,
              }))}
            />
          </div>
        )}
      </div>
      {(sizes.length > 1 || pieces > 1 || hideLabel) && (
        <p
          className="mt-1 min-h-4 text-xs text-navy/70"
          data-testid="cost-per-piece"
          aria-live="polite"
        >
          {figure !== "" &&
            (pieces > 1 || saved) &&
            `${saved ? "Saved" : "Saves"} as ${pieceMoney(pieceCostOf(sent, sizes))} a piece`}
        </p>
      )}
      {ask && (
        <div
          role="group"
          aria-labelledby={`${id}-ask`}
          className="mt-2 rounded-lg border border-warning/30 bg-warning-bg/50 px-3 py-2.5 text-sm text-navy"
        >
          <p id={`${id}-ask`} role="alert" className="font-medium">
            Is this cost per {packWord} or per piece?
            {hideLabel && <span className="sr-only"> {text}</span>}
          </p>
          <div className="mt-2 flex flex-wrap gap-2">
            {costReadings(entry, ask, sizes).map((next) => {
              const chosen = answer?.per === next.per && answer.figure === next.figure;
              return (
                <button
                  key={`${next.per}-${next.figure}`}
                  type="button"
                  aria-pressed={chosen}
                  disabled={busy}
                  // the second click of a double click never answers a question that just came up under it
                  onClick={(e) => e.detail < 2 && onAnswer(next)}
                  className={cn(
                    "min-h-[44px] flex-1 basis-52 rounded-lg border px-3 py-2 text-sm font-medium transition-colors",
                    chosen
                      ? "border-brand-600 bg-brand-600 text-white"
                      : "border-brand-300 bg-white text-brand-600 hover:bg-brand-50",
                    busy && "opacity-50",
                  )}
                >
                  {reading(next, ask.factor)}
                </button>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
