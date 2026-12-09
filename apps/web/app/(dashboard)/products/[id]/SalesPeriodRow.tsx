"use client";

import * as React from "react";
import { INSIGHT_MAX_WINDOW_MONTHS, insightPeriodFrom } from "@routeflow/types";
import { Segmented } from "@/components/insights/Segmented";
import {
  PERIOD_PRESETS,
  formatDay,
  type PeriodMonths,
} from "@/components/insights/insights-format";

const DATE_INPUT =
  "min-h-[32px] w-36 rounded-md border border-surface-border bg-white px-2 py-1 text-xs text-navy";

/**
 * W-1498 — the Sales card's period row: the insights panel's preset control, From / To day
 * inputs and the window the server resolved. Controlled; the card owns the state.
 */
export function SalesPeriodRow({
  preset,
  from,
  to,
  window,
  invalid,
  onPreset,
  onFrom,
  onTo,
}: {
  preset: PeriodMonths | null;
  from: string;
  to: string;
  window: { from: string; to: string } | undefined;
  invalid: boolean;
  onPreset: (months: PeriodMonths) => void;
  onFrom: (day: string) => void;
  onTo: (day: string) => void;
}) {
  // OB-10 F084: one segmented control; From / To show only for Custom (or a range the user already typed).
  const [custom, setCustom] = React.useState(false);
  const showDates = custom || (preset == null && (!!from || !!to));
  return (
    <div className="mb-4 space-y-1.5">
      <div className="flex flex-wrap items-center gap-2">
        <Segmented<number>
          options={[
            ...PERIOD_PRESETS.map((p) => ({ value: p.months, label: p.label, aria: p.aria })),
            { value: 0, label: "Custom", aria: "Custom date range" },
          ]}
          value={showDates ? 0 : (preset ?? -1)}
          onChange={(v) => {
            setCustom(v === 0);
            if (v !== 0) onPreset(v as PeriodMonths);
          }}
          label="Period"
        />
        {showDates && (
          <>
            <label className="flex items-center gap-1 text-xs text-navy/70">
              From
              <input
                type="date"
                value={from}
                min={to ? insightPeriodFrom(to, INSIGHT_MAX_WINDOW_MONTHS) : undefined}
                onChange={(e) => onFrom(e.target.value)}
                className={DATE_INPUT}
              />
            </label>
            <label className="flex items-center gap-1 text-xs text-navy/70">
              To
              <input
                type="date"
                value={to}
                onChange={(e) => onTo(e.target.value)}
                className={DATE_INPUT}
              />
            </label>
          </>
        )}
        {window && (
          <p className="text-xs text-navy/60">
            {formatDay(window.from)} – {formatDay(window.to)}
          </p>
        )}
      </div>
      {invalid && (
        <p role="alert" className="text-xs text-danger">
          From must be on or before To
        </p>
      )}
    </div>
  );
}
