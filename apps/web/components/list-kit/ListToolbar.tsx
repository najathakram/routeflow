"use client";

import * as React from "react";
import { Search } from "lucide-react";

// Search, the screen's own filters, the Columns control and an export slot, in one row that wraps
// at phone width (SA-1300 (a)). The kit owns no filter: each screen hands its filters in.

export interface ListToolbarProps {
  search: string;
  onSearchChange: (next: string) => void;
  searchPlaceholder: string;
  /** The screen's own filters (status chips, dates, selects). */
  filters?: React.ReactNode;
  /** The Columns control (`ColumnPicker`). */
  columns?: React.ReactNode;
  /** The screen's export button, which calls `@/lib/export` as the screens do today. */
  exportSlot?: React.ReactNode;
}

export function ListToolbar({
  search,
  onSearchChange,
  searchPlaceholder,
  filters,
  columns,
  exportSlot,
}: ListToolbarProps) {
  return (
    <div className="flex flex-wrap items-center gap-2.5 border-b border-surface-border px-4 py-3">
      {filters}
      <div className="flex w-full items-center gap-2 sm:ml-auto sm:w-auto">
        <div className="relative w-full sm:w-56">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-navy/40" />
          <input
            type="search"
            aria-label={searchPlaceholder}
            placeholder={searchPlaceholder}
            value={search}
            onChange={(e) => onSearchChange(e.target.value)}
            className="h-8 w-full rounded-lg border border-surface-border bg-white pl-8 pr-3 text-xs text-navy placeholder:text-navy/40 focus:border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500"
          />
        </div>
        {columns}
        {exportSlot}
      </div>
    </div>
  );
}
