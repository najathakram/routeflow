import { formatQtySplit, plural, storedUnitSplit, unitWords } from "@routeflow/pricing";
import { DecimalInput } from "@/components/MoneyInput";
import type { LineItemState } from "./edit-body";

/**
 * W-2583: the quantity of a sent sale's unit line, a count of its unit. W-2801: while that count is the stored one the line
 * keeps its loose pieces, and says so under it ("3 Cases", "+ 8 pcs"): the Qty column is too narrow for both side by side.
 * From md up it is 68 px, so the unit stands under the count too: beside it, a word like "Cases" cuts the digits off.
 */
export function UnitLineQty({
  item,
  onChange,
}: {
  item: LineItemState;
  onChange: (qty: number) => void;
}) {
  const kept = storedUnitSplit(item, item.storedLine);
  return (
    <>
      <div className="flex min-w-0 items-center gap-1 md:flex-col md:items-end md:text-right">
        <DecimalInput
          aria-label="Qty"
          decimals={0}
          min={0}
          value={item.qty}
          onChange={(v) => onChange(v ?? 0)}
          className="h-9 w-full min-w-0 rounded border border-surface-border bg-white px-2 text-right text-sm text-navy focus:border-transparent focus:outline-none focus:ring-1 focus:ring-brand-500"
        />
        <span className="shrink-0 text-xs text-navy/60">
          {plural(item.unitLabel ?? "", item.qty)}
        </span>
      </div>
      {!item.storedLine && (item.unitFactor ?? 0) > 1 && (
        <span className="block text-right text-xs text-navy/70">
          {item.qty * item.unitFactor!} {unitWords().baseShortFor(item.qty * item.unitFactor!)}
        </span>
      )}
      {kept && (
        <span
          data-testid="unit-line-loose"
          className="mt-1 block whitespace-nowrap text-right text-xs text-navy/60"
        >
          + {formatQtySplit({ ...kept, boxes: 0 })}
        </span>
      )}
    </>
  );
}
