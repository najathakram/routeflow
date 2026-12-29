/**
 * B1567 PR-3 (decision 2026-12-02-import-stock, Q5-O2): what the products import does with a
 * products export it reads back. Pinned by products-export-import-symmetry.spec.ts.
 */
import type { ImportNote } from "@routeflow/types";
import { PRODUCT_EXPORT_READ_ONLY_HEADERS, normalizeHeader } from "./import-columns";
import { readOnlyColumnsNote, type ReadOnlyHome } from "./import-notes";

const READ_ONLY_KEYS = new Set(PRODUCT_EXPORT_READ_ONLY_HEADERS.map(normalizeHeader));
const PRICE_PER_UNIT_KEY = normalizeHeader("Price per unit");

/** B1566 / N3 (live-ruling 2026-12-02): where each read-only export column is changed instead (W-2410: or nowhere). */
export const READ_ONLY_COLUMN_HOME: Readonly<Record<string, ReadOnlyHome>> = {
  "Unit SKU": "editor",
  "Avg cost": "worked-out",
  Stock: "inventory",
  Active: "editor",
  "Units sold": "worked-out",
  "Net sales": "worked-out",
  "Last sold date": "worked-out",
  "Stock as of": "worked-out",
};
const HOME_BY_KEY = new Map(
  Object.entries(READ_ONLY_COLUMN_HOME).map(([h, home]) => [normalizeHeader(h), home]),
);

/**
 * Splits the file's unresolved headers. The export's read-only columns are named once, in one
 * note that says they are ignored and where each can be changed instead; they are never reported as unknown.
 */
export function splitReadOnlyColumns(unresolved: readonly string[]): {
  unknownColumns: string[];
  readOnlyNote: ImportNote | null;
} {
  const byHome: Record<ReadOnlyHome, string[]> = { editor: [], inventory: [], "worked-out": [] };
  const columns: string[] = [];
  for (const h of unresolved) {
    if (!READ_ONLY_KEYS.has(normalizeHeader(h))) continue;
    columns.push(h);
    byHome[HOME_BY_KEY.get(normalizeHeader(h)) ?? "worked-out"].push(h);
  }
  return {
    unknownColumns: unresolved.filter((h) => !READ_ONLY_KEYS.has(normalizeHeader(h))),
    readOnlyNote: columns.length === 0 ? null : readOnlyColumnsNote(columns, byHome),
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
