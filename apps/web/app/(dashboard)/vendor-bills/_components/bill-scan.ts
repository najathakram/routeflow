import { round3 } from "@routeflow/pricing";
import { archivedMessage, resolveProductByCode } from "@/lib/barcode-resolve";
import { sellableOnly } from "@/lib/product-search-groups";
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
    return { miss: `Scan lookup failed for ${code.trim()} — try again` };
  }
}

/**
 * W-3266: where a scan lands. `existing` (from `scanTarget`) counts up; otherwise `fresh` fills an untouched
 * empty last row, or is appended. `at` is the line touched.
 */
export function placeScan<
  R extends {
    productId: string;
    description: string;
    qty: string;
    unitCost: string;
    packSize?: number | string;
  },
>(rows: R[], existing: number, fresh: R, countUp: (row: R, qty: string) => R, into?: number) {
  // Scanned into a line's own empty field: that line takes it.
  if (into !== undefined && rows[into] && !rows[into].productId) {
    return { rows: rows.map((row, i) => (i === into ? fresh : row)), at: into };
  }
  if (existing >= 0) {
    const next = rows.map((row, i) =>
      i === existing ? countUp(row, String(round3(parseFloat(row.qty || "1") + 1))) : row,
    );
    return { rows: next, at: existing };
  }
  const last = rows[rows.length - 1];
  const empty = last && !last.productId && !last.description && !last.unitCost && !last.packSize;
  const at = empty && last.qty === "1" ? rows.length - 1 : rows.length;
  return { rows: [...rows.slice(0, at), fresh], at };
}

let lineKey = 0;
/** Which row this is, whatever its position: a lookup can answer after rows moved. Screen-only. */
export const nextLineKey = () => `line-${++lineKey}`;

/** A saved bill's Edit rows as `scanTarget` reads them; a locked line is never counted up. */
export const rowsForScan = (
  rows: Array<{ productId: string; packSize: string; unitLabel?: string | null; locked?: boolean }>,
) =>
  rows.map((r) => ({
    productId: r.locked ? "" : r.productId,
    packSize: parseInt(r.packSize, 10) || undefined,
    unitLabel: r.unitLabel ?? undefined,
  }));

export const packText = ({ packSize }: { packSize?: number }) => (packSize ? String(packSize) : "");
