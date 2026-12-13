"use client";

import * as React from "react";
import { MIN_QTY } from "./purchase-orders-edit";

const btn =
  "min-h-6 rounded px-2 py-1 text-[12.5px] font-semibold text-white/80 hover:bg-white/10 hover:text-white focus:outline-none focus:ring-2 focus:ring-white";

/** W-1991: the bar over the PO lines while editing. The table owns the lines; nothing saves here. */
export function PurchaseOrderBulkBar({
  count,
  boxed,
  onSetQuantity,
  onRemove,
  onClear,
}: {
  count: number;
  /** A picked line is boxed: say what the number means for it. */
  boxed: boolean;
  onSetQuantity: (qty: number) => void;
  onRemove: () => void;
  onClear: () => void;
}) {
  const [asking, setAsking] = React.useState(false);
  const [value, setValue] = React.useState("");
  const [problem, setProblem] = React.useState("");
  const hintId = React.useId();

  const apply = () => {
    const qty = Number(value);
    const ok = qty >= MIN_QTY; // the line editor's own minimum
    setProblem(ok ? "" : `Enter a quantity of at least ${MIN_QTY}.`);
    if (!ok) return;
    setAsking(false);
    onSetQuantity(qty);
  };

  return (
    <div
      role="region"
      aria-label="Bulk actions"
      className="mb-2 flex flex-wrap items-center gap-2 rounded-lg bg-navy px-3 py-2 text-white shadow-dropdown"
    >
      <b role="status" className="text-[13px]">
        {count} selected
      </b>
      <button
        type="button"
        aria-expanded={asking}
        onClick={() => setAsking((a) => !a)}
        className={btn}
      >
        Set quantity
      </button>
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
            Quantity
            <input
              type="number"
              step={0.001}
              autoFocus
              aria-describedby={boxed ? hintId : undefined}
              value={value}
              onChange={(e) => setValue(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && apply()}
              className="w-28 rounded border border-white/30 bg-white px-2 py-1 text-sm text-navy"
            />
          </label>
          <button type="button" onClick={apply} className={btn}>
            Apply
          </button>
          {boxed && (
            <span id={hintId} className="text-xs">
              Boxed lines take this as whole boxes.
            </span>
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
