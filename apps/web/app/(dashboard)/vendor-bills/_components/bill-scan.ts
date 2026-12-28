import { archivedMessage, resolveProductByCode } from "@/lib/barcode-resolve";
import type { LastPrices } from "@/lib/api/vendor-bills";
import { pickedLastCost, scanTarget } from "@/lib/bill-case-prefill";
import { displayProductName } from "@/lib/product-display";
import { sellableOnly } from "@/lib/product-search-groups";
import type { LineItemRow } from "./bill-line";
import type { ProductOption } from "./ProductCombobox";

/**
 * W-2561: one scanned code on a supplier bill. `product` is the exact match, never a guess and never a family.
 * Without one, `miss` says why; `matches` (near ones to offer, maybe none) is set only when the item is unknown.
 */
export async function resolveBillScan(
  code: string,
): Promise<{ product?: ProductOption; matches?: ProductOption[]; miss: string }> {
  const miss = `Item not found: ${code.trim()}`;
  try {
    const result = await resolveProductByCode<ProductOption>(code);
    if (result.archived) return { miss: archivedMessage(result.product) };
    if (result.notFound) return { matches: [], miss };
    const matches = sellableOnly(result.matches ?? [result.product]);
    if (result.ambiguous || matches.length === 0) return { matches, miss };
    return { product: matches[0], miss };
  } catch {
    return { miss: "Scan lookup failed — try again" };
  }
}

/** The rows with one more of a scanned product: on its own line when it has one, else on a new line. */
export function withScanned(rows: LineItemRow[], product: ProductOption, billedPrices: LastPrices) {
  const { existing, fresh } = scanTarget(product, rows);
  if (existing >= 0)
    return rows.map((li, i) =>
      i === existing ? { ...li, qty: String(parseFloat(li.qty || "1") + 1) } : li,
    );
  const newItem: LineItemRow = {
    productId: product.id,
    description: displayProductName(product),
    ...fresh,
    ...pickedLastCost(product, fresh, billedPrices),
  };
  // Replace a single empty item if present
  if (rows.length === 1 && !rows[0].productId && !rows[0].description) return [newItem];
  return [...rows, newItem];
}
