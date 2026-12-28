import { isCaseCostSuspect } from "@routeflow/pricing";
import type { LastBilledPrice } from "@routeflow/types";
import { fmtCalendarDate } from "@/lib/formatting";
import type { CaseRow } from "./CasePackHint";

type Product = { id: string; unitsPerBox?: number | null; pricePerUnit?: number | string | null };

/**
 * W-3053: what this supplier last charged for the line's product in its case size, said under the line. It changes
 * nothing by itself; the tap is the same as typing that cost.
 */
export function LastBillOffer({
  row,
  prices,
  products,
  onUse,
  className = "",
}: {
  row: CaseRow;
  prices?: LastBilledPrice[];
  products: readonly Product[];
  onUse: (typed: { unitCost: string; touched: true; costTyped: true }) => void;
  className?: string;
}) {
  const product = products.find((p) => p.id === row.productId);
  if (!product || row.unitLabel || row.locked) return null;
  const pack = Math.max(Math.trunc(Number(row.packSize) || 0), 1);
  // A bill line that didn't say its pack counts as a piece only on a product not sold in cases.
  const unsaid = Number(product.unitsPerBox ?? 0) > 1 ? null : 1;
  const last = prices
    ?.filter((l) => l.productId === product.id && (l.packSize ?? unsaid) === pack)
    .sort((a, b) => b.billedOn.localeCompare(a.billedOn))[0];
  if (!last || isCaseCostSuspect(last.unitCost, Number(product.pricePerUnit ?? 0))) return null;
  const cost = last.unitCost.toFixed(4).replace(/00$/, "");
  const inUse = row.unitCost !== "" && Number(row.unitCost) === last.unitCost;
  return (
    <div className={`flex min-h-9 flex-wrap items-center gap-2 text-xs text-navy ${className}`}>
      <p className="min-w-0 break-words">{`Last bill ${cost} on ${fmtCalendarDate(last.billedOn)}`}</p>
      {/* Stays after the tap, so the focus does: a scanner's next Enter then changes nothing. */}
      <button
        type="button"
        onClick={() => inUse || onUse({ unitCost: cost, touched: true, costTyped: true })}
        className="min-h-9 rounded border border-brand-500 bg-white px-3 py-1.5 font-medium text-brand-600 hover:bg-brand-50 focus:outline-none focus:ring-2 focus:ring-brand-500"
      >
        {inUse ? "In use" : `Use ${cost}`}
      </button>
    </div>
  );
}
