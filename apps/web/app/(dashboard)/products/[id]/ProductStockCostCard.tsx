"use client";

import Link from "next/link";
import { Button } from "@routeflow/ui/web";
import { unitsLabel } from "@/lib/stock-label";
import { CostPerBox } from "@/components/CostPerBox";
import { Cost } from "@/components/cost/CostDisplay";
import { HiddenCost } from "@/components/HiddenCost";
import { useMaySeeCost } from "@/lib/api/my-permissions";

/**
 * The On hand figure. UX audit 2026-11-24 F56: a count below zero read "-4 bag" here while the page header said
 * "0 in stock · 4 oversold". Same words as the header's `stockCountLabel`: zero on hand, and how many went past it
 * (grouped like the count beside it).
 */
export function onHandLabel(
  currentStock: number,
  unitsPerBox?: number | null,
  unit?: string | null,
): string {
  const n = Number(currentStock);
  if (Number.isFinite(n) && n < 0)
    return `${unitsLabel(0, unitsPerBox, unit)} · ${(-n).toLocaleString("en-US")} oversold`;
  return unitsLabel(currentStock, unitsPerBox, unit);
}

/**
 * The product detail's "Stock & Cost" card. Not rendered for a FAMILY container (non-stocked, non-sellable):
 * the page owns that rule. Extracted from page.tsx, which is at its size-ratchet cap.
 */
export function ProductStockCostCard({
  product,
  stockStatus,
  currentStock,
  onSetCost,
  onCount,
  pricesV2,
}: {
  product: any;
  stockStatus: "IN_STOCK" | "LOW" | "OUT_OF_STOCK";
  currentStock: number;
  onSetCost: () => void;
  /** Staff only: opens Count / Adjust (the page passes nothing for anyone else). */
  onCount?: () => void;
  pricesV2?: boolean;
}) {
  const seesCost = useMaySeeCost();
  // J9: on a generic with variants, On hand IS its own not-yet-split stock (no second row).
  const isSplitParent = !product.parentProductId && (product.variants?.length ?? 0) > 0;
  return (
    <div className="overflow-hidden rounded-lg border border-surface-border bg-white shadow-card">
      <div className="flex items-center justify-between border-b border-surface-border px-4 py-3">
        <h3 className="text-[11px] font-semibold uppercase tracking-[0.08em] text-navy/70">
          Stock &amp; Cost
        </h3>
        <div className="flex items-center gap-3">
          {onCount && (
            <Button size="sm" variant="secondary" onClick={() => onCount()}>
              Count / Adjust
            </Button>
          )}
          <Button size="sm" variant="secondary" onClick={() => onSetCost()}>
            Set cost
          </Button>
        </div>
      </div>
      <div className="px-4">
        {pricesV2 !== true && (
          <>
            <div className="flex items-center justify-between gap-3 border-b border-surface-border py-3 text-sm">
              <span
                className="min-w-0 text-navy/70"
                title={
                  isSplitParent
                    ? "Stock on this generic not yet attributed to a variant"
                    : undefined
                }
              >
                On hand
                {isSplitParent && (
                  <span className="block text-xs text-navy/50">Not yet split to variants</span>
                )}
              </span>
              <span className="shrink-0 whitespace-nowrap text-right font-mono font-medium tabular-nums text-navy">
                {onHandLabel(currentStock, product.unitsPerBox, product.unit)}
              </span>
            </div>
            <div className="flex items-center justify-between border-b border-surface-border py-3 text-sm">
              <span className="text-navy/70">Waitlist</span>
              <span
                className={
                  (product.stockAlertCount ?? 0) > 0
                    ? "font-mono font-medium tabular-nums text-amber-700"
                    : "font-mono font-medium tabular-nums text-navy/50"
                }
              >
                {product.stockAlertCount ?? 0} waiting for restock
              </span>
            </div>
          </>
        )}
        <div className="flex items-center justify-between border-b border-surface-border py-3 text-sm">
          <span className="text-navy/70">Avg cost</span>
          {product.averageCost != null ? (
            <Cost>
              <CostPerBox
                averageCost={parseFloat(String(product.averageCost))}
                unitsPerBox={product.unitsPerBox}
                className="text-right font-mono font-medium tabular-nums text-navy"
              />
            </Cost>
          ) : !seesCost ? (
            <HiddenCost />
          ) : (
            <button
              type="button"
              onClick={() => onSetCost()}
              title="No cost basis recorded — click to set one"
              className="inline-flex items-center gap-1 rounded-full bg-amber-100 px-2 py-0.5 text-[11px] font-semibold text-amber-800 transition-colors hover:bg-amber-200"
            >
              No cost set
            </button>
          )}
        </div>
        <Link
          href={`/inventory/movements?product=${product.id}`}
          className="block py-3 text-xs font-semibold text-brand-600 hover:underline"
        >
          View stock movements →
        </Link>
      </div>
    </div>
  );
}
