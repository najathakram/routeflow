import { formatUnitCounts, summarizeLineCounts, type CountableLine } from "@routeflow/pricing";
import { isCharge, type LineItemState } from "./_components/use-sale-submit";

/**
 * W-2719 / W-2703: the New invoice lines that are goods (never the seeded blank row or a charge),
 * each with the product read for it, for the two counts under the lines.
 */
export function goodsLines(items: LineItemState[], ...known: Array<ReadonlyMap<string, any>>) {
  return items
    .filter(
      (it) => !isCharge(it) && (it.productId || it.description.trim() || Number(it.unitPrice) > 0),
    )
    .map((it) => ({
      ...it,
      product: it.productId
        ? known.map((m) => m.get(it.productId!)).find((p) => p != null)
        : undefined,
    }));
}

/** "3 boxes · 5 pcs": the words the order page prints under the same "Total quantity" label. */
export const goodsCount = (goods: ReadonlyArray<CountableLine>): string =>
  formatUnitCounts(summarizeLineCounts(goods)) || "0";

export { ProductTotals } from "@/components/ProductTotals";
