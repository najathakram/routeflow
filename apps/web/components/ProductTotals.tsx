import { summarizeByFamily, type CountableLine } from "@routeflow/pricing";
import { productFamily, type DisplayProductLike } from "@/lib/product-display";

export type ProductTotalsLine = Omit<CountableLine, "product"> & {
  productId?: string | null;
  product?: (CountableLine["product"] & DisplayProductLike & { id: string }) | null;
};

/**
 * W-2719: every flavor of a product added up, under the lines, so a pile can be checked against the
 * invoice. A screen aid only: never printed (a browser print can reach the customer).
 */
export function ProductTotals({ lines }: { lines: ReadonlyArray<ProductTotalsLine> }) {
  const rows = summarizeByFamily(lines, (line) =>
    line.productId || line.product ? productFamily(line.product) : null,
  );
  if (!rows.length) return null;
  return (
    <section
      aria-labelledby="product-totals-heading"
      className="mt-4 border-t border-surface-border pt-4 text-sm text-navy print:hidden"
    >
      <h3 id="product-totals-heading" className="mb-1 font-medium">
        Total by product
      </h3>
      <ul>
        {rows.map((row) => (
          <li key={row.key} className="flex justify-between gap-4 py-1">
            <span className="min-w-0 break-words text-navy/70">{row.name}</span>
            <span className="shrink-0 whitespace-nowrap text-right tabular-nums">
              {row.headline}
              {row.detail && <span className="block text-xs text-navy/70">{row.detail}</span>}
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}
