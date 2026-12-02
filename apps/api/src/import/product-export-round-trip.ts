/**
 * B1567 PR-3 (decision 2026-12-02-import-stock, Q5-O2): what the products import does with a
 * products export it reads back. Pinned by products-export-import-symmetry.spec.ts.
 */
import { PRODUCT_EXPORT_READ_ONLY_HEADERS, normalizeHeader } from "./import-columns";

const READ_ONLY_KEYS = new Set(PRODUCT_EXPORT_READ_ONLY_HEADERS.map(normalizeHeader));
const PRICE_PER_UNIT_KEY = normalizeHeader("Price per unit");

/** The row warning when an export's `Price per unit` meets a product whose pack changed since. */
export const PRICE_PACK_CHANGED_WARNING =
  "Price per unit not imported: pack changed since this export";

/** Splits the file's unresolved headers: the export's read-only columns are named once, never as unknown. */
export function splitReadOnlyColumns(unresolved: readonly string[]): {
  unknownColumns: string[];
  readOnlyWarning: string | null;
} {
  const readOnly = unresolved.filter((h) => READ_ONLY_KEYS.has(normalizeHeader(h)));
  return {
    unknownColumns: unresolved.filter((h) => !READ_ONLY_KEYS.has(normalizeHeader(h))),
    readOnlyWarning:
      readOnly.length === 0
        ? null
        : `Columns not imported (read-only in the products export): ${readOnly.join(", ")}.`,
  };
}

/** True when the file's price column is the export's own `Price per unit` (a plain `Rate` is not anchored). */
export function isPackAnchoredPrice(priceHeader: string | undefined): boolean {
  return priceHeader !== undefined && normalizeHeader(priceHeader) === PRICE_PER_UNIT_KEY;
}

/**
 * The export's `Price per unit` is the price of the pack the export was taken with: it applies only
 * when the row's `Units per case` (blank = no pack) equals the stored pack.
 */
export function packChangedSinceExport(rowPack: unknown, storedPack: unknown): boolean {
  const pack = (v: unknown) => (v == null || v === "" ? null : Number(v));
  return pack(rowPack) !== pack(storedPack);
}
