"use client";

import * as React from "react";
import { useCostDisplay } from "@/components/cost/CostDisplay";
import { costInRange, MIN_QTY } from "./purchase-orders-edit";

const btn =
  "min-h-6 rounded px-2 py-1 text-[12.5px] font-semibold text-white/80 hover:bg-white/10 hover:text-white focus:outline-none focus:ring-2 focus:ring-white";

export type CostKind = "cost" | "percent";
/** One picked line's cost now and after a cost action; `after` is null when the line would be skipped. */
export interface CostPreviewRow {
  line: number;
  now: string;
  after: string | null;
}
const FORM = {
  qty: {
    button: "Set quantity",
    label: "Quantity",
    bad: `Enter a quantity of at least ${MIN_QTY}.`,
  },
  cost: { button: "Set cost", label: "Cost", bad: "Enter a cost from 0 to 999,999." },
  percent: {
    button: "Change cost by %",
    label: "Percent",
    bad: "Enter a percent of -100 or more.",
  },
} as const;
type Ask = keyof typeof FORM;
/** The typed number if this action accepts it, else null (a blank box is not 0). */
const accepted = (ask: Ask, value: string) => {
  const n = value.trim() === "" ? NaN : Number(value);
  const ok = ask === "qty" ? n >= MIN_QTY : ask === "cost" ? costInRange(n) : n >= -100;
  return ok && Number.isFinite(n) ? n : null;
};

/** W-1991: the bar over the PO lines while editing. The table owns the lines; nothing saves here. */
export function PurchaseOrderBulkBar({
  count,
  boxed,
  onSetQuantity,
  onCost,
  previewCost,
  onRemove,
  onClear,
}: {
  count: number;
  /** A picked line is boxed: say what the number means for it. */
  boxed: boolean;
  onSetQuantity: (qty: number) => void;
  /** PR3b: Set cost (typed value) or Change cost by % (a percent). Nothing saves until Save. */
  onCost: (kind: CostKind, n: number) => void;
  previewCost: (kind: CostKind, n: number) => CostPreviewRow[];
  onRemove: () => void;
  onClear: () => void;
}) {
  const [asking, setAsking] = React.useState<Ask | null>(null);
  const [value, setValue] = React.useState("");
  const [problem, setProblem] = React.useState("");
  const hintId = React.useId();
  const { shown } = useCostDisplay();
  const ask = (a: Ask) => {
    setAsking(asking === a ? null : a);
    setValue("");
    setProblem("");
  };

  const apply = () => {
    if (!asking) return;
    const n = accepted(asking, value);
    setProblem(n === null ? FORM[asking].bad : "");
    if (n === null) return;
    setAsking(null);
    if (asking === "qty") onSetQuantity(n);
    else onCost(asking, n);
  };
  const typed = asking && asking !== "qty" ? accepted(asking, value) : null;
  const rows = asking && asking !== "qty" && typed !== null ? previewCost(asking, typed) : [];
  const changing = rows.filter((r) => r.after !== null).length;
  const skipping = rows.length - changing;

  return (
    <div
      role="region"
      aria-label="Bulk actions"
      className="mb-2 flex flex-wrap items-center gap-2 rounded-lg bg-navy px-3 py-2 text-white shadow-dropdown"
    >
      <b role="status" className="text-[13px]">
        {count} selected
      </b>
      {(["qty", "cost", "percent"] as const).map((a) => (
        <button
          key={a}
          type="button"
          aria-expanded={asking === a}
          onClick={() => ask(a)}
          className={btn}
        >
          {FORM[a].button}
        </button>
      ))}
      {(["Remove", "Clear"] as const).map((name) => (
        <button
          key={name}
          type="button"
          onClick={name === "Remove" ? onRemove : onClear}
          className={btn}
        >
          {name}
        </button>
      ))}
      {asking && (
        <span className="flex basis-full flex-wrap items-center gap-2">
          <label className="flex items-center gap-1 text-xs">
            {FORM[asking].label}
            <input
              key={asking}
              type="number"
              step={asking === "qty" ? 0.001 : "any"}
              autoFocus
              aria-describedby={boxed ? hintId : undefined}
              value={value}
              onChange={(e) => {
                setValue(e.target.value);
                setProblem("");
              }}
              onKeyDown={(e) => e.key === "Enter" && apply()}
              className="w-28 rounded border border-white/30 bg-white px-2 py-1 text-sm text-navy"
            />
          </label>
          <button type="button" onClick={apply} className={btn}>
            Apply
          </button>
          {boxed && (
            <span id={hintId} className="text-xs">
              {asking === "qty"
                ? "Boxed lines take this as whole boxes."
                : asking === "cost"
                  ? "Boxed lines take this as the cost of a whole box."
                  : "Boxed lines change their cost per box."}
            </span>
          )}
          {rows.length > 0 && (
            <b role="status" className="basis-full text-xs">
              {changing === 0 ? "No line" : `${changing} line${changing === 1 ? "" : "s"}`} will
              change{skipping > 0 && `, ${skipping} skipped`}
            </b>
          )}
          {rows.length > 0 && shown && (
            <ul
              aria-label="Cost before and after"
              tabIndex={0}
              className="m-0 max-h-28 basis-full list-none overflow-y-auto p-0 text-xs"
            >
              {rows.map((r) => (
                <li key={r.line}>
                  {r.after === null
                    ? `Line ${r.line}: ${r.now === "" ? "no cost" : `now ${r.now}`}, skipped`
                    : `Line ${r.line}: now ${r.now === "" ? "no cost" : r.now}, after ${r.after}`}
                </li>
              ))}
            </ul>
          )}
          {problem && (
            <span role="alert" className="text-xs text-amber-200">
              {problem}
            </span>
          )}
        </span>
      )}
    </div>
  );
}
