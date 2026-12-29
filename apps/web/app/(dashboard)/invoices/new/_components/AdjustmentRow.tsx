import { MoneyInput } from "@/components/MoneyInput";

/** New invoice's signed "Adjustment" (moved out of page.tsx unchanged, W-3531): below zero takes money off. */
export function AdjustmentRow({
  value,
  onChange,
}: {
  value: number;
  onChange: (value: number) => void;
}) {
  return (
    <div className="flex items-center justify-between gap-2">
      <span className="text-navy/70">Adjustment</span>
      <span className="relative flex items-center">
        <span aria-hidden className="absolute left-2 text-navy/70">
          $
        </span>
        <MoneyInput
          allowNegative
          placeholder="0.00"
          value={value}
          onChange={(v) => onChange(v ?? 0)}
          className="w-28 rounded border border-surface-border bg-white py-1 pl-5 pr-2 text-right text-sm text-navy focus:border-transparent focus:outline-none focus:ring-1 focus:ring-brand-500"
        />
      </span>
    </div>
  );
}
