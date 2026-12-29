import {
  archivedMessage,
  resolveProductByCode,
  SCAN_LOOKUP_TIMEOUT_MS,
} from "@/lib/barcode-resolve";
import { scanTarget } from "@/lib/bill-case-prefill";
import { displayProductName } from "@/lib/product-display";
import { sellableOnly } from "@/lib/product-search-groups";
import type { ProductOption } from "./ProductCombobox";

/**
 * W-2561: one scanned code on a supplier bill. `product` is the exact match, never a guess and never a family.
 * Without one, `miss` says why; `matches` (near ones to offer, maybe none) is set only when the item is unknown.
 * A lookup without an answer ends: Save and Create wait for it.
 */
export async function resolveBillScan(
  code: string,
): Promise<{ product?: ProductOption; matches?: ProductOption[]; miss: string }> {
  const miss = `Item not found: ${code.trim()}`;
  try {
    const opts = { timeoutMs: SCAN_LOOKUP_TIMEOUT_MS };
    const result = await resolveProductByCode<ProductOption>(code, opts);
    if (result.archived) return { miss: archivedMessage(result.product) };
    if (result.notFound) return { matches: [], miss };
    const matches = sellableOnly(result.matches ?? [result.product]);
    if (result.ambiguous || matches.length === 0) return { matches, miss };
    return { product: matches[0], miss };
  } catch {
    return { miss: `Scan lookup failed for ${code.trim()}. Scan it again.` };
  }
}

/**
 * The lines with a scanned product on them: one more on the line of the same unit, else a new line. Call it on the
 * newest lines, so two answers together both count.
 */
export function withScanned<Row extends Parameters<typeof scanTarget>[1][number] & { qty: string }>(
  rows: Row[],
  product: ProductOption,
  toRow: (
    fresh: { productId: string; description: string } & ReturnType<typeof scanTarget>["fresh"],
  ) => Row,
): Row[] {
  const { existing, fresh } = scanTarget(product, rows);
  if (existing >= 0)
    return rows.map((row, i) =>
      i === existing ? { ...row, qty: String(parseFloat(row.qty || "1") + 1) } : row,
    );
  return [
    ...rows,
    toRow({ productId: product.id, description: displayProductName(product), ...fresh }),
  ];
}
