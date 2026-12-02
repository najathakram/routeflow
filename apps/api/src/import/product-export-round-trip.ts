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

/** B1566 / N3 (live-ruling 2026-12-02): where each read-only export column is changed instead. */
export const READ_ONLY_COLUMN_HOME: Readonly<Record<string, string>> = {
  "Unit SKU": "changed in the product editor",
  "Avg cost": "kept by the cost ledger",
  Stock: "set by the inventory import",
  Active: "changed in the product editor",
  "Units sold": "sales figures, never imported",
  "Net sales": "sales figures, never imported",
  "Last sold date": "sales figures, never imported",
};
const HOME_BY_KEY = new Map(
  Object.entries(READ_ONLY_COLUMN_HOME).map(([h, home]) => [normalizeHeader(h), home]),
);

/**
 * Splits the file's unresolved headers. The export's read-only columns are named once, in one
 * warning that says where each is changed instead; they are never reported as unknown.
 */
export function splitReadOnlyColumns(unresolved: readonly string[]): {
  unknownColumns: string[];
  readOnlyWarning: string | null;
} {
  const byHome = new Map<string, string[]>();
  for (const h of unresolved) {
    if (!READ_ONLY_KEYS.has(normalizeHeader(h))) continue;
    const home = HOME_BY_KEY.get(normalizeHeader(h)) ?? "not imported";
    byHome.set(home, [...(byHome.get(home) ?? []), h]);
  }
  const parts = [...byHome].map(([home, cols]) => `${cols.join(", ")} (${home})`);
  return {
    unknownColumns: unresolved.filter((h) => !READ_ONLY_KEYS.has(normalizeHeader(h))),
    readOnlyWarning:
      parts.length === 0 ? null : `Not imported from the products export: ${parts.join("; ")}.`,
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
