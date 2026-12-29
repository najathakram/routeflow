"use client";

import * as React from "react";
import Link from "next/link";
import { Trash2 } from "lucide-react";
import { cn } from "@routeflow/ui/web";
import { DecimalInput } from "@/components/MoneyInput";
import { fmtDate } from "@/lib/formatting";
import {
  computeQtyVariance,
  type StockCountLocalRow as Row,
  type StockCountMode,
} from "@/lib/api/stock-count";

const DECIMAL_UNITS = ["kg", "g", "liter", "litre", "l", "oz", "lb", "pound", "ml"];
function isDecimalUnit(unit: string) {
  return DECIMAL_UNITS.includes(unit.toLowerCase());
}

/** Amend only: what the first count found, where stock has moved since. New tab, so the count stays open. */
export function FirstCountNote({ row }: { row: Row }) {
  const moved = row.firstCount ? Number((row.expectedQty - row.firstCount.qty).toFixed(3)) : 0;
  if (!row.firstCount || moved === 0) return null;
  return (
    <div className="text-xs text-navy/70">
      Counted {row.firstCount.qty} on {fmtDate(row.firstCount.at)}.{" "}
      <Link
        href={`/inventory/movements?product=${row.productId}`}
        target="_blank"
        className="underline hover:text-navy"
      >
        {Math.abs(moved)} {moved < 0 ? "fewer" : "more"} since
      </Link>
      .
    </div>
  );
}

interface StockCountRowProps {
  row: Row;
  selected: boolean;
  flashing: boolean;
  onToggleSelect: (productId: string) => void;
  onChangeQty: (productId: string, qty: number) => void;
  onChangeMode: (productId: string, mode: StockCountMode) => void;
  onRemove: (productId: string) => void;
}

export const StockCountRow = React.memo(function StockCountRow({
  row,
  selected,
  flashing,
  onToggleSelect,
  onChangeQty,
  onChangeMode,
  onRemove,
}: StockCountRowProps) {
  const decimals = isDecimalUnit(row.unit) ? 3 : 0;
  const delta = computeQtyVariance(row);
  const replacingDown = row.mode === "REPLACE" && row.countedQty < row.expectedQty;

  return (
    <tr
      className={cn(
        "border-b border-surface-border transition-colors",
        flashing ? "bg-brand-50" : "hover:bg-surface-raised",
      )}
    >
      <td className="px-3 py-2">
        <input
          type="checkbox"
          checked={selected}
          onChange={() => onToggleSelect(row.productId)}
          className="h-4 w-4 cursor-pointer rounded border-surface-border accent-brand-500"
        />
      </td>
      <td className="px-3 py-2">
        <div className="text-sm font-medium text-navy">{row.name}</div>
        <div className="text-xs text-navy/70">
          {row.sku ? `${row.sku} · ` : ""}
          {row.unit}
        </div>
        <FirstCountNote row={row} />
      </td>
      <td className="px-3 py-2 text-right text-sm text-navy/70">{row.expectedQty}</td>
      <td className="px-3 py-2">
        <DecimalInput
          value={row.countedQty}
          onChange={(v) => onChangeQty(row.productId, v ?? 0)}
          decimals={decimals}
          min={Math.min(0, row.expectedQty)}
          max={9999999.999}
          className="w-24 px-2 py-1 text-right"
        />
      </td>
      <td className="px-3 py-2">
        <select
          value={row.mode}
          onChange={(e) => onChangeMode(row.productId, e.target.value as StockCountMode)}
          className="rounded border border-surface-border px-2 py-1 text-sm text-navy focus:outline-none focus:ring-2 focus:ring-brand-500"
        >
          <option value="ADD">Add to existing</option>
          <option value="REPLACE">Replace count</option>
        </select>
      </td>
      <td
        className={cn(
          "px-3 py-2 text-right text-sm font-medium",
          delta > 0 ? "text-success" : delta < 0 ? "text-danger" : "text-navy/70",
        )}
      >
        {delta > 0 ? "+" : ""}
        {delta}
        {replacingDown && <div className="text-[10px] font-normal text-warning">below current</div>}
      </td>
      <td className="px-3 py-2 text-right">
        <button
          type="button"
          onClick={() => onRemove(row.productId)}
          className="rounded p-1 text-navy/70 hover:bg-surface-raised hover:text-danger"
          title="Remove row"
        >
          <Trash2 size={16} />
        </button>
      </td>
    </tr>
  );
});
