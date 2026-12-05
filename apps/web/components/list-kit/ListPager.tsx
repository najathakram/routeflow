"use client";

import * as React from "react";
import { cn } from "@routeflow/ui/web";
import { useClampPage } from "@/lib/hooks/useUrlPage";

// The numbered pager and "Showing x-y of n" that each list copied by hand (SA-1300 (a), K13). Same
// text, same buttons and the same seven-button window as the legacy pager for the same inputs.

export interface ListPagerProps {
  page: number;
  setPage: (next: number | ((prev: number) => number)) => void;
  limit: number;
  total: number;
  totalPages: number;
  /** Plural noun for the count line, for example "credit notes". */
  noun: string;
  /** Page sizes for the "Rows per page" choice; omitted, the choice is not shown. */
  limits?: readonly number[];
  onLimitChange?: (limit: number) => void;
  /** Also show « (first page) and » (last page) beside Previous and Next. Off by default (IF-9b: on for Products). */
  firstLast?: boolean;
  /**
   * Add a "Show all" choice to Rows per page; picking it calls onLimitChange(0). A screen-only extra (Products), never
   * one of `limits`, so a screen decides itself whether to keep it. With `limit` 0 the count line reads "Showing all".
   */
  showAllOption?: boolean;
}

const PAGE_BUTTON =
  "rounded border border-surface-border bg-white px-3 py-1.5 text-sm font-medium text-navy hover:bg-surface-raised disabled:opacity-40 disabled:cursor-not-allowed transition-colors";

/** The page numbers the legacy pager shows: at most seven, windowed around the current page. */
export function pagerWindow(page: number, totalPages: number): number[] {
  const out: number[] = [];
  for (let i = 0; i < Math.min(totalPages, 7); i++) {
    const p = totalPages <= 7 ? i + 1 : page <= 4 ? i + 1 : page + i - 3;
    if (p >= 1 && p <= totalPages) out.push(p);
  }
  return out;
}

export function pagerSummary(page: number, limit: number, total: number, noun: string): string {
  if (total <= 0) return `No ${noun} found`;
  if (limit <= 0) return `Showing all ${total} ${noun}`;
  return `Showing ${(page - 1) * limit + 1}–${Math.min(page * limit, total)} of ${total} ${noun}`;
}

export function ListPager({
  page,
  setPage,
  limit,
  total,
  totalPages,
  noun,
  limits,
  onLimitChange,
  firstLast = false,
  showAllOption = false,
}: ListPagerProps) {
  // A page past the end (rows deleted, a narrower filter) lands on the last real page.
  useClampPage(setPage, page, totalPages);

  return (
    <div className="flex flex-wrap items-center justify-between gap-4">
      <div className="flex items-center gap-3">
        <p className="text-sm text-navy/70">{pagerSummary(page, limit, total, noun)}</p>
        {limits && onLimitChange && (
          <label className="flex items-center gap-1.5">
            <span className="text-xs text-navy/70">Rows per page</span>
            <select
              value={limit}
              onChange={(e) => {
                onLimitChange(Number(e.target.value));
                setPage(1);
              }}
              className="h-8 rounded-lg border border-surface-border bg-white px-2 text-xs text-navy focus:border-brand-500 focus:outline-none focus:ring-1 focus:ring-brand-500"
            >
              {limits.map((n) => (
                <option key={n} value={n}>
                  {n}
                </option>
              ))}
              {showAllOption && <option value={0}>Show all</option>}
            </select>
          </label>
        )}
      </div>
      {totalPages > 1 && (
        <nav aria-label="Pages" className="flex items-center gap-1">
          {firstLast && (
            <button
              type="button"
              aria-label="First page"
              disabled={page <= 1}
              onClick={() => setPage(1)}
              className={PAGE_BUTTON}
            >
              «
            </button>
          )}
          <button
            type="button"
            disabled={page <= 1}
            onClick={() => setPage((p) => p - 1)}
            className={PAGE_BUTTON}
          >
            Previous
          </button>
          {pagerWindow(page, totalPages).map((p) => (
            <button
              type="button"
              key={p}
              aria-current={p === page ? "page" : undefined}
              onClick={() => setPage(p)}
              className={cn(
                "rounded border px-3 py-1.5 text-sm font-medium transition-colors",
                p === page
                  ? "border-brand-500 bg-brand-500 text-white"
                  : "border-surface-border bg-white text-navy hover:bg-surface-raised",
              )}
            >
              {p}
            </button>
          ))}
          <button
            type="button"
            disabled={page >= totalPages}
            onClick={() => setPage((p) => p + 1)}
            className={PAGE_BUTTON}
          >
            Next
          </button>
          {firstLast && (
            <button
              type="button"
              aria-label="Last page"
              disabled={page >= totalPages}
              onClick={() => setPage(totalPages)}
              className={PAGE_BUTTON}
            >
              »
            </button>
          )}
        </nav>
      )}
    </div>
  );
}
