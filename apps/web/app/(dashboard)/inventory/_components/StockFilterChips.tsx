"use client";

import { STATUS_CHIP_CLASS } from "@/app/(dashboard)/products/_components/product-status";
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
        data-state={showInactive ? "on" : "off"}
        onClick={onToggleInactive}
        className={STATUS_CHIP_CLASS}
      >
        Inactive
      </button>
      <ClearFiltersButton active={anyFilter} onClear={onClear} />
    </>
  );
}
