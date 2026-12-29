"use client";

import * as React from "react";
import { Trash2 } from "lucide-react";
import { cn } from "@routeflow/ui/web";
import { DecimalInput, MoneyInput } from "@/components/MoneyInput";
import { LINE_ROW_CLASS, MOBILE_FIELD_LABEL, lineRowGrid } from "../row-grid";
import { saleLineIssue, type LineItemState } from "./use-sale-submit";

const FIELD =
  "h-9 w-full rounded border border-surface-border bg-white px-2 text-sm text-navy focus:border-transparent focus:outline-none focus:ring-1 focus:ring-brand-500 max-md:h-11";

/**
 * W-2606: a charge on the sale form (delivery, setup, a pallet fee): a name, a quantity and a price. No product, so no
 * search, unit, price history or cost. The same grid and phone card as a product line. The name is the row's first
 * input, which is what gets focus when the charge is added.
 */
export function ChargeLineRow({
  item,
  rowRefs,
  showAvgCost,
  total,
  onChange,
  onRemove,
}: {
  item: LineItemState;
  rowRefs: React.RefObject<Map<string, HTMLDivElement>>;
  showAvgCost: boolean;
  /** The line total as money text. */
  total: string;
  onChange: (patch: Partial<LineItemState>) => void;
  onRemove: (e: React.MouseEvent) => void;
}) {
  const issue = saleLineIssue(item);
  return (
    <div
      ref={(el) => {
        if (el) rowRefs.current?.set(item.key, el);
        else rowRefs.current?.delete(item.key);
      }}
      className={cn(LINE_ROW_CLASS, lineRowGrid(true, showAvgCost))}
    >
      <label className="min-w-0 max-md:col-span-3 max-md:col-start-1 max-md:row-start-1">
        <span className={MOBILE_FIELD_LABEL}>Charge name</span>
        <input
          type="text"
          aria-label="Charge name"
          placeholder="Charge name"
          maxLength={256}
          value={item.description}
          onChange={(e) => onChange({ description: e.target.value })}
          className={FIELD}
        />
      </label>
      <label data-qty-cell className="min-w-0 max-md:col-span-2">
        <span className={MOBILE_FIELD_LABEL}>Quantity</span>
        <DecimalInput
          decimals={3}
          min={0}
          aria-label="Quantity"
          value={item.qty}
          onChange={(v) => onChange({ qty: v ?? 0 })}
          className={cn(FIELD, "text-right")}
        />
      </label>
      <label className="min-w-0 max-md:col-span-2">
        <span className={MOBILE_FIELD_LABEL}>Price</span>
        <MoneyInput
          min={0}
          aria-label="Price"
          value={item.unitPrice}
          onChange={(v) => onChange({ unitPrice: v ?? 0 })}
          className={cn(FIELD, "text-right")}
        />
      </label>
      {/* keeps the Avg. cost column (2xl) in step with the product lines */}
      {showAvgCost && <span aria-hidden className="hidden 2xl:block" />}
      <span
        data-testid="line-total-amount"
        className="hidden whitespace-nowrap pt-2 text-right text-sm font-medium text-navy md:block"
      >
        {issue ? "Not counted" : total}
      </span>
      <button
        type="button"
        onClick={onRemove}
        className="flex items-center justify-center rounded p-1 text-navy/60 hover:text-danger transition-colors md:h-9 max-md:col-start-4 max-md:row-start-1 max-md:h-11 max-md:w-11 max-md:justify-self-end"
        title="Remove item"
      >
        <Trash2 className="h-4 w-4" />
      </button>
      <div
        data-testid="line-total-mobile"
        className="flex items-center justify-between gap-2 text-sm font-semibold text-navy max-md:col-span-full md:hidden"
      >
        <span className="text-xs font-medium text-navy/70">Line total</span>
        {issue ? "Not counted" : total}
      </div>
      {issue && <p className="col-span-full text-xs font-medium text-danger">{issue}</p>}
    </div>
  );
}
