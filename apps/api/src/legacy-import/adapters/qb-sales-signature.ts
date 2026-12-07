import { SALES_LINES_SAMPLE_NAMES } from "./sales-lines-sample";

// B1405: the ONE place that says "this header row is a QuickBooks Desktop sales-lines export", for callers that must
// REFUSE such a file (the old Settings > Import > Invoices importer would post every row as an open SENT invoice).
// Unlike `adapter.matches` (exact 9 columns, exact order, for READING a file) this is a tolerant signature for a safety
// refusal: names are compared after trim, lower-casing and collapsing spaces; order, empty columns and extra columns
// do not matter. The trait that makes the old importer post wrong invoices is the sales-lines columns with a
// per-line description (nothing says what is paid, so every document lands SENT); the second half is judged by the caller.
// The page's own 8 key columns (no description column) are not this shape and still import.

const norm = (h: string): string => h.trim().replace(/\s+/g, " ").toLowerCase();

// QuickBooks Desktop's own report names for the money and quantity columns, beside the names this adapter was verified on.
// A column counts toward the signature under any of its names.
const ALIASES: Record<string, string[]> = {
  quantity: ["quantity", "qty"],
  "item price": ["item price", "sales price", "rate"],
  total: ["total", "amount"],
};
const NAMED = SALES_LINES_SAMPLE_NAMES.filter((n): n is NonNullable<typeof n> => n !== null).map(
  norm,
);
/** SKU is the one named column a person may rename; the other seven must be there (under any of their names). */
const REQUIRED = NAMED.filter((n) => n !== "sku");
const KNOWN = new Set([...NAMED, ...Object.values(ALIASES).flat()]);

/**
 * The SHAPE only. Whether the file also states what is paid (a status or balance the importer really reads) is the
 * caller's call: the old importer owns those key names and its own data decides.
 */
export function looksLikeQuickBooksSalesExport(headers: readonly string[]): boolean {
  const names = new Set(headers.map(norm).filter((h) => h !== ""));
  if (!REQUIRED.every((r) => (ALIASES[r] ?? [r]).some((a) => names.has(a)))) return false;
  // the per-line description column (its spelling is not verified): any column beyond the known names
  return [...names].some((h) => !KNOWN.has(h));
}
