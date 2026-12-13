"use client";

import * as React from "react";

const btn =
  "rounded px-2 py-1 text-[12.5px] font-semibold text-white/80 hover:bg-white/10 hover:text-white focus:outline-none focus:ring-2 focus:ring-white";

/** W-1991: the bar over the PO lines while editing. The table owns the lines; nothing saves here. */
export function PurchaseOrderBulkBar({
  count,
  onSetQuantity,
  onRemove,
  onClear,
}: {
  count: number;
  onSetQuantity: (qty: number) => void;
  onRemove: () => void;
  onClear: () => void;
}) {
  const [asking, setAsking] = React.useState(false);
  const [value, setValue] = React.useState("");
  const [problem, setProblem] = React.useState<string | null>(null);

  const apply = () => {
    const qty = Number(value);
    setProblem(qty > 0 ? null : "Enter a quantity above zero.");
    if (!(qty > 0)) return;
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
      <button type="button" onClick={onRemove} className={btn}>
        Remove
      </button>
      <button type="button" onClick={onClear} className={btn}>
        Clear
      </button>
      {asking && (
        <span className="flex basis-full flex-wrap items-center gap-2">
          <input
            type="number"
            step={0.001}
            autoFocus
            aria-label="Quantity for the selected lines"
            value={value}
            onChange={(e) => setValue(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") apply();
            }}
            className="w-28 rounded border border-white/30 bg-white px-2 py-1 text-sm text-navy"
          />
          <button type="button" onClick={apply} className={btn}>
            Apply
          </button>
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
