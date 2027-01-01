"use client";

import * as React from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Info } from "lucide-react";
import { cn } from "@routeflow/ui/web";
import { useBelowBreakpoint } from "@/lib/hooks/useBelowBreakpoint";
import { formatMoney } from "@/lib/format";
import { CostPerBox } from "@/components/CostPerBox";
import { Cost } from "@/components/cost/CostDisplay";
import { HiddenCost } from "@/components/HiddenCost";
import { useMaySeeCost } from "@/lib/api/my-permissions";
import { costPerSellingUnit, unitsLabelParts } from "@routeflow/pricing";
import {
  ProductStatusBadge,
  getProductStatus,
} from "@/app/(dashboard)/products/_components/product-status";
import { displayProductName } from "@/lib/product-display";
import type { CostingMethod } from "@/lib/api/products";
import { useSortableData } from "@/lib/use-sortable-data";
import { SortableTh } from "@/components/SortableTh";
import { visibleStockRows } from "./stock-kpis";
import {
  InventoryCards,
  type InventoryCardItem,
  InventorySortControl,
  STOCK_TEXT_CLASS,
  stockState,
} from "./InventoryCards";

export interface StockItem extends InventoryCardItem {
  isActive: boolean;
  /** Additive: `getStockOverview` already selects this, just not previously
   *  typed here — needed so a row's "Assign to variants" split (PR-D) can
   *  hide the cost-override field for STANDARD-costed generics. */
  costingMethod?: CostingMethod;
  /** W-1299: the family facts ride on the stock overview (no second catalog read). A variant stores only
   *  its own label in `name`; `parent` is its family when that family is in this tenant, else null.
   *  `hasVariants` counts ACTIVE variants only. Optional so a row from an older API reads as standalone.
   *  `kind` (FAMILY / VARIANT / STANDARD) lets Create purchase order drop a family with no catalog read;
   *  absent from an older API, and then that window reads the catalog itself, as it did. */
  kind?: string | null;
  variantName?: string | null;
  nameIsWhole?: boolean;
  parentProductId?: string | null;
  parent?: { name: string } | null;
  hasVariants?: boolean;
}

/** Parent/variant lookup for the "Assign to variants" row action (PR-D), keyed by product id and built
 *  from the stock-overview rows (W-1299). */
export interface VariantInfo {
  parentProductId: string | null;
  hasVariants: boolean;
}

/**
 * Stock-tab table extracted into its own component so the sort hook + memoised
 * filter live in a single place. Sort is hover-revealed per the shared
 * convention — the chevron only appears on header hover or when the column is
 * the active sort.
 */
// Module-level so `useSortableData`'s memo hits across renders (an inline object missed every time).
const shownCost = (i: StockItem) => costPerSellingUnit(Number(i.averageCost ?? 0), i.unitsPerBox);
const STOCK_COMPARATORS: Partial<Record<string, (a: StockItem, b: StockItem) => number>> = {
  currentStock: (a, b) => Number(a.currentStock) - Number(b.currentStock),
  unitsPerBox: (a, b) => (a.unitsPerBox ?? -1) - (b.unitsPerBox ?? -1),
  // Sorts on the figure shown: the box cost for a boxed product.
  averageCost: (a, b) => shownCost(a) - shownCost(b),
  totalValue: (a, b) => Number(a.totalValue ?? 0) - Number(b.totalValue ?? 0),
};

export function StockTable({
  stockItems,
  stockSearch,
  missingCostOnly,
  sectionFilter,
  showInactive = false,
  onShowInactive,
  sectionNameById,
  setAdjustPreselectId,
  setShowAdjustModal,
  onSetCost,
  variantInfoById,
  onAssignToVariants,
  scrollToId,
  onScrolled,
}: {
  stockItems: StockItem[];
  stockSearch: string;
  /** Show only products with no cost basis (toggled from the valuation card chip) */
  missingCostOnly: boolean;
  /** Regulated-section filter: "" (all) | "any" | "none" | <sectionId> */
  sectionFilter: string;
  /** OB-11: the "Inactive" chip. Off (default) hides inactive rows. */
  showInactive?: boolean;
  /** Turns the Inactive chip on: the empty state offers it when only inactive products match. */
  onShowInactive?: () => void;
  sectionNameById: Map<string, string>;
  setAdjustPreselectId: (id: string | undefined) => void;
  setShowAdjustModal: (v: boolean) => void;
  onSetCost: (item: StockItem) => void;
  /** Parent/variant lookup (PR-D) — keyed by product id; a row's "Assign to
   *  variants" action only renders when the entry exists, has no
   *  `parentProductId`, and `hasVariants`. */
  variantInfoById: Map<string, VariantInfo>;
  onAssignToVariants: (item: StockItem) => void;
  /** Product id to scroll to + briefly highlight (set when a search suggestion
   *  is picked). Left unset while it's not found — e.g. a filter still hides
   *  the row on this render — so the effect retries once `sorted` changes
   *  (the caller clears any filter that would hide it). */
  scrollToId?: string | null;
  /** Called once the target row has actually been found and scrolled to, so
   *  the caller can clear `scrollToId`. */
  onScrolled?: () => void;
}) {
  const seesCost = useMaySeeCost();
  // 1) Filter by search first so sort only operates on visible rows.
  const matching = React.useCallback(
    (includeInactive: boolean) => {
      const q = stockSearch.trim().toLowerCase();
      let rows = visibleStockRows(stockItems, includeInactive);
      if (missingCostOnly) rows = rows.filter((i) => i.averageCost == null);
      if (sectionFilter === "any") rows = rows.filter((i) => i.trackedCategoryId != null);
      else if (sectionFilter === "none") rows = rows.filter((i) => i.trackedCategoryId == null);
      else if (sectionFilter) rows = rows.filter((i) => i.trackedCategoryId === sectionFilter);
      if (!q) return rows;
      return rows.filter((i) =>
        [i.name, i.sku, i.category].some((field) => (field ?? "").toLowerCase().includes(q)),
      );
    },
    [stockItems, stockSearch, missingCostOnly, sectionFilter],
  );
  const filtered = React.useMemo(() => matching(showInactive), [matching, showInactive]);

  // 2) Sort. Numeric columns get explicit comparators so "100" sorts after
  // "20" (string compare would put it first).
  const { sorted, sortKey, sortDir, requestSort, setSort } = useSortableData(filtered, {
    defaultKey: "name",
    defaultDir: "asc",
    comparators: STOCK_COMPARATORS,
  });

  // 3) Scroll-to + brief highlight support for a picked search suggestion.
  // `scrollToId` may not resolve to a visible row on the render it's set on
  // (a filter can still be clearing) — the effect just no-ops and retries the
  // next time `sorted` changes, rather than giving up.
  const rowRefs = React.useRef<Map<string, HTMLTableRowElement>>(new Map());
  const [flashId, setFlashId] = React.useState<string | null>(null);

  // W-1299: ONE layout is built, the one this width shows. Both used to be built for every product (the
  // other hidden by CSS), so a 2,500-product catalog mounted 5,000 rows. The hook alone decides: the table
  // shell carries no `hidden md:block`, because the hook asks `max-width: 767px` and Tailwind's `md` asks
  // `min-width: 768px`, and at a fractional width between the two (zoom, display scaling) neither matches,
  // which would leave the table built and hidden.
  const isPhone = useBelowBreakpoint("md");
  const router = useRouter();
  const cardsRef = React.useRef<HTMLDivElement>(null);

  React.useEffect(() => {
    if (!scrollToId) return;
    // The phone layout has no table rows: find the product's card by its title link. The href is compared as
    // a string, never placed in a selector, so no id can break the lookup.
    const href = `/products/${scrollToId}`;
    const el = isPhone
      ? (Array.from(cardsRef.current?.querySelectorAll<HTMLElement>("a[href]") ?? [])
          .find((a) => a.getAttribute("href") === href)
          ?.closest<HTMLElement>("li") ?? null)
      : rowRefs.current.get(scrollToId);
    if (!el) return;
    el.scrollIntoView({ block: "center", behavior: "smooth" });
    // Only table rows draw the flash; setting it on a phone would re-render every card for nothing.
    if (!isPhone) setFlashId(scrollToId);
    onScrolled?.();
  }, [scrollToId, sorted, onScrolled, isPhone]);

  React.useEffect(() => {
    if (!flashId) return;
    const handle = setTimeout(() => setFlashId(null), 1600);
    return () => clearTimeout(handle);
  }, [flashId]);

  if (filtered.length === 0) {
    const q = stockSearch.trim();
    const inactiveCount = showInactive || !onShowInactive ? 0 : matching(true).length;
    return (
      <div className="bg-white py-10 text-center text-navy/70">
        {q
          ? `No products match "${q}"`
          : missingCostOnly
            ? "Every product has a cost basis — nothing to fix here."
            : "No products found."}
        {inactiveCount > 0 && (
          <p className="mt-2">
            {inactiveCount === 1
              ? "1 inactive product matches."
              : `${inactiveCount} inactive products match.`}{" "}
            <button
              type="button"
              onClick={onShowInactive}
              className="min-h-11 font-medium text-brand-600 underline md:min-h-0"
            >
              Show inactive
            </button>
          </p>
        )}
      </div>
    );
  }

  if (isPhone) {
    return (
      // Phone cards (below md): same rows, sort and actions as the table; the table takes over from md up.
      <div ref={cardsRef} className="space-y-3 p-3 md:hidden">
        <InventorySortControl sortKey={sortKey} sortDir={sortDir} onSort={setSort} />
        <InventoryCards
          items={sorted}
          sectionNameById={sectionNameById}
          variantInfoById={variantInfoById}
          onSetCost={(item) => onSetCost(item as StockItem)}
          onAdjust={(id) => {
            setAdjustPreselectId(id);
            setShowAdjustModal(true);
          }}
          onAssignToVariants={(item) => onAssignToVariants(item as StockItem)}
        />
      </div>
    );
  }

  return (
    <>
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="border-b border-surface-border bg-surface-raised text-xs text-navy/70">
            <tr>
              <SortableTh
                name="name"
                current={sortKey}
                dir={sortDir}
                onSort={requestSort}
                className="px-4 py-3 font-medium"
              >
                Product
              </SortableTh>
              <SortableTh
                name="sku"
                current={sortKey}
                dir={sortDir}
                onSort={requestSort}
                className="px-4 py-3 font-medium"
              >
                SKU
              </SortableTh>
              <SortableTh
                name="category"
                current={sortKey}
                dir={sortDir}
                onSort={requestSort}
                className="px-4 py-3 font-medium"
              >
                Category
              </SortableTh>
              <SortableTh
                name="currentStock"
                current={sortKey}
                dir={sortDir}
                onSort={requestSort}
                className="px-4 py-3 font-medium"
              >
                Current stock
              </SortableTh>
              <SortableTh
                name="unitsPerBox"
                align="right"
                current={sortKey}
                dir={sortDir}
                onSort={requestSort}
                className="whitespace-nowrap px-4 py-3 font-medium"
              >
                Per Box
              </SortableTh>
              <SortableTh
                name="averageCost"
                align="right"
                current={sortKey}
                dir={sortDir}
                onSort={requestSort}
                className="whitespace-nowrap px-4 py-3 font-medium"
              >
                <span className="inline-flex items-center gap-1">
                  Avg cost
                  <span title="Shows standard cost for products on standard costing, or weighted average cost for AVCO, FIFO and LIFO. Updates automatically when supplier bills are received.">
                    <Info className="h-3 w-3 text-navy/30 cursor-help" />
                  </span>
                </span>
              </SortableTh>
              <SortableTh
                name="totalValue"
                align="right"
                current={sortKey}
                dir={sortDir}
                onSort={requestSort}
                className="whitespace-nowrap px-4 py-3 font-medium"
              >
                Total value
              </SortableTh>
              <th className="px-4 py-3" />
            </tr>
          </thead>
          <tbody className="divide-y divide-surface-border">
            {sorted.map((item) => (
              <tr
                key={item.id}
                ref={(el) => {
                  if (el) rowRefs.current.set(item.id, el);
                  else rowRefs.current.delete(item.id);
                }}
                onClick={(e) => {
                  // F091: the row opens the product; a click on an action or link inside it keeps its own job.
                  if ((e.target as HTMLElement).closest("a,button")) return;
                  router.push(`/products/${item.id}`);
                }}
                className={cn(
                  "group cursor-pointer transition-colors hover:bg-surface-raised/50",
                  item.currentStock <= 0 && "bg-danger-bg/30",
                  flashId === item.id && "bg-brand-50 hover:bg-brand-50",
                )}
              >
                <td className="px-4 py-3 font-medium text-navy">
                  <span className="inline-flex items-center gap-1.5">
                    {displayProductName(item)}
                    {item.trackedCategoryId && (
                      <span
                        className="rounded-full border border-brand-200 bg-brand-50 px-2 py-0.5 text-[11px] font-medium text-brand-700"
                        title={sectionNameById.get(item.trackedCategoryId) ?? "Regulated type"}
                      >
                        {sectionNameById.get(item.trackedCategoryId) ?? "Type"}
                      </span>
                    )}
                  </span>
                </td>
                <td className="px-4 py-3 font-mono text-navy">{item.sku ?? "—"}</td>
                <td className="px-4 py-3 text-navy/70">{item.category ?? "—"}</td>
                <td className="px-4 py-3">
                  {/* currentStock is stored in PIECES, so a boxed product never wears its box noun:
                    the piece count leads (bold) and the box breakdown sits under it, muted. */}
                  {(() => {
                    const [main, breakdown] = unitsLabelParts(
                      Number(item.currentStock),
                      item.unitsPerBox,
                      item.unit,
                    );
                    const state = stockState(item);
                    return (
                      <div className="flex flex-col items-start gap-0.5">
                        <span className={cn("font-semibold tabular-nums", STOCK_TEXT_CLASS[state])}>
                          {main}
                        </span>
                        {breakdown && (
                          <span className="text-xs tabular-nums text-navy/60">{breakdown}</span>
                        )}
                        <ProductStatusBadge
                          status={getProductStatus(item)}
                          currentStock={item.currentStock}
                        />
                        {item.reorderPoint != null && (
                          <span className="text-xs tabular-nums text-navy/60">
                            Reorder at {item.reorderPoint}
                          </span>
                        )}
                      </div>
                    );
                  })()}
                </td>
                <td className="px-4 py-3 text-right tabular-nums text-navy/70">
                  {item.unitsPerBox != null ? item.unitsPerBox : "—"}
                </td>
                <td className="px-4 py-3 text-right tabular-nums text-navy/70">
                  {item.averageCost != null ? (
                    <Cost>
                      <CostPerBox averageCost={item.averageCost} unitsPerBox={item.unitsPerBox} />
                    </Cost>
                  ) : !seesCost ? (
                    <HiddenCost />
                  ) : (
                    <button
                      type="button"
                      onClick={() => onSetCost(item)}
                      title="No cost basis recorded — click to set one"
                      className="inline-flex items-center gap-1 rounded-full bg-amber-100 px-2 py-0.5 text-[11px] font-semibold text-amber-800 transition-colors hover:bg-amber-200"
                    >
                      No cost set
                    </button>
                  )}
                </td>
                <td className="px-4 py-3 text-right tabular-nums text-navy/70">
                  {item.totalValue != null ? <Cost>{formatMoney(item.totalValue)}</Cost> : "—"}
                </td>
                <td className="px-4 py-3">
                  <div className="flex items-center justify-end gap-3">
                    <button
                      type="button"
                      onClick={() => onSetCost(item)}
                      className="text-xs font-medium text-brand-600 transition-colors hover:underline"
                    >
                      Set cost
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setAdjustPreselectId(item.id);
                        setShowAdjustModal(true);
                      }}
                      className="text-xs font-medium text-brand-600 transition-colors hover:underline"
                    >
                      Adjust
                    </button>
                    {(() => {
                      const info = variantInfoById.get(item.id);
                      if (!info || info.parentProductId || !info.hasVariants) return null;
                      return (
                        <button
                          type="button"
                          onClick={() => onAssignToVariants(item)}
                          className="text-xs font-medium text-brand-600 transition-colors hover:underline"
                        >
                          Assign to variants
                        </button>
                      );
                    })()}
                    <Link
                      href={`/inventory/movements?product=${item.id}`}
                      className="text-xs text-brand-500 hover:underline"
                    >
                      Movements
                    </Link>
                    <Link
                      href={`/products/${item.id}#h-sales`}
                      className="text-xs text-brand-500 hover:underline"
                    >
                      Sales history
                    </Link>
                    <Link
                      href={`/products/${item.id}`}
                      className="text-xs text-brand-500 hover:underline"
                    >
                      Open product
                    </Link>
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}
