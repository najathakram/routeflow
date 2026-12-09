"use client";

import { DecimalInput } from "@/components/MoneyInput";
import { useProductUnits } from "@/lib/api/product-units";
import { plural, unitWords } from "@routeflow/pricing";

/** A level line's quantity: a whole count of the unit, with the piece total under it (none at factor 1). */
export function LevelCount({
  item,
  enabled,
  locked,
  onCount,
}: {
  item: { productId?: string | null; unitLabel?: string | null; qty: number };
  enabled: boolean;
  locked: boolean;
  onCount: (n: number) => void;
}) {
  const units = useProductUnits(item.productId ?? "", enabled && !!item.productId);
  const factor = units.data?.find((u) => u.label === item.unitLabel)?.factorToBase ?? 0;
  return (
    <div className="flex flex-col gap-0.5" data-testid="level-count">
      <div className="flex items-center gap-1">
        <DecimalInput
          decimals={0}
          min={0}
          readOnly={locked}
          aria-disabled={locked || undefined}
          aria-label={`${item.unitLabel} count`}
          value={item.qty}
          onChange={(v) => onCount(Math.max(0, Math.trunc(v ?? 0)))}
          className="h-9 min-w-0 flex-1 rounded border border-surface-border bg-white px-2 text-right text-sm text-navy focus:border-transparent focus:outline-none focus:ring-1 focus:ring-brand-500 aria-disabled:opacity-60 max-md:h-11"
        />
        {/* The unit the count is in, worded by the vocabulary helper (apple-ux 2026-10-13: Qty never said "Case"). */}
        <span className="shrink-0 text-xs text-navy/70">
          {plural(item.unitLabel ?? "", item.qty)}
        </span>
      </div>
      {factor > 1 && (
        <span className="text-right text-xs text-navy/70">
          {item.qty * factor} {unitWords().baseShortFor(item.qty * factor)}
        </span>
      )}
    </div>
  );
}
