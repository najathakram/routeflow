import { archivedMessage, resolveProductByCode } from "@/lib/barcode-resolve";
import { scanTarget } from "@/lib/bill-case-prefill";
import { displayProductName } from "@/lib/product-display";
import { sellableOnly } from "@/lib/product-search-groups";
import type { ProductOption } from "./ProductCombobox";
import type { ScanPlace } from "./use-bill-scans";

/**
 * W-2561: one scanned code on a supplier bill. `product` is the exact match, never a guess and never a family.
 * Without one, `miss` says why; `matches` (near ones to offer, maybe none) is set only when the item is unknown.
 */
export async function resolveBillScan(code: string, opts?: { timeoutMs?: number }) {
  const miss = `Item not found: ${code.trim()}`;
  try {
    const result = await resolveProductByCode<ProductOption>(code, opts);
    if (result.archived) return { miss: archivedMessage(result.product) };
    if (result.notFound) return { matches: [], miss };
    const matches = sellableOnly(result.matches ?? [result.product]);
    if (result.ambiguous || matches.length === 0) return { matches, miss };
    return { product: matches[0], miss };
  } catch {
    return { miss: `Scan lookup failed for ${code.trim()}. Scan it again.`, failed: true };
  }
}

let last = 0;
/** Gives each line a number of its own, so a scan finds its line again (W-3302). */
export const numbered = <Row extends object>(rows: Row[]) =>
  rows.map((row) => ({ ...row, line: ++last }));

/**
 * The lines with a scanned product on them: in `line` when given (none when it is gone); else one more on the line of
 * the same unit, but not on one that waits for a scan of its own; else a new line. Call it on the newest lines, so two
 * answers together both count.
 */
export function withScanned<Row extends Parameters<typeof scanTarget>[1][number] & { qty: string }>(
  rows: Array<Row & { line?: number }>,
  product: ProductOption,
  toRow: (
    fresh: { productId: string; description: string } & ReturnType<typeof scanTarget>["fresh"],
  ) => Row,
  fill: (row: Row) => Row,
  { line, waiting }: ScanPlace,
): Row[] {
  if (line) return rows.map((row) => (row.line === line ? fill(row) : row));
  const free = rows.map((row) => (waiting.includes(row.line) ? { ...row, locked: true } : row));
  const { existing, fresh } = scanTarget(product, free);
  if (existing >= 0)
    return rows.map((row, i) =>
      i === existing ? { ...row, qty: String(parseFloat(row.qty || "1") + 1) } : row,
    );
  return [
    ...rows,
    ...numbered([
      toRow({ productId: product.id, description: displayProductName(product), ...fresh }),
    ]),
  ];
}
