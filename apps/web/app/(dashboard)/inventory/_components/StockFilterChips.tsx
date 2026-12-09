"use client";

import { cn } from "@routeflow/ui/web";
import { ClearFiltersButton } from "@/components/list-kit/ClearFiltersButton";

/** OB-11 (F030, F100): the Stock tab's "Inactive" chip (inactive rows are hidden until it is on) and Clear filters. */
export function StockFilterChips({
  showInactive,
  onToggleInactive,
  anyFilter,
  onClear,
}: {
  showInactive: boolean;
  onToggleInactive: () => void;
  /** True when a search, section, missing-cost or the Inactive chip is set. */
  anyFilter: boolean;
  onClear: () => void;
}) {
  return (
    <>
      <button
        type="button"
        aria-pressed={showInactive}
        onClick={onToggleInactive}
        className={cn(
          "rounded-full border px-3 py-1 text-xs font-medium transition-colors",
          showInactive
            ? "border-brand-500 bg-brand-50 text-brand-700"
            : "border-surface-border text-navy/70 hover:bg-surface-raised",
        )}
      >
        Inactive
      </button>
      <ClearFiltersButton active={anyFilter} onClear={onClear} />
    </>
  );
}
