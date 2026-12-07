import { SALES_LINES_SAMPLE_NAMES } from "./sales-lines-sample";

// B1405: the ONE place that says "this header row is a QuickBooks Desktop sales-lines export", for callers that must
// REFUSE such a file (the old Settings > Import > Invoices importer would post every row as an open SENT invoice).
// Unlike `adapter.matches` (exact 9 columns, exact order, for READING a file) this is a tolerant signature for a safety
// refusal: names are compared after trim, lower-casing and collapsing spaces; order, empty columns and extra columns
// do not matter. The trait that makes the old importer post wrong invoices is the pair "the sales-lines columns with a
// per-line description, and no status or balance column" (nothing says what is paid, so every document lands SENT).
// The page's own 8 key columns (no description column) are not this shape and still import.

const norm = (h: string): string => h.trim().replace(/\s+/g, " ").toLowerCase();

const NAMED = SALES_LINES_SAMPLE_NAMES.filter((n): n is NonNullable<typeof n> => n !== null).map(
  norm,
);
/** SKU is the one named column a person may rename; the other seven must be there. */
const REQUIRED = NAMED.filter((n) => n !== "sku");
/** Any of these says what is paid or owed, so the file is a status-carrying (Zoho-style) invoice list. */
const STATUS_COLUMNS = ["invoice status", "status", "balance due", "balance", "outstanding amount"];

export function looksLikeQuickBooksSalesExport(headers: readonly string[]): boolean {
  const names = new Set(headers.map(norm).filter((h) => h !== ""));
  if (!REQUIRED.every((r) => names.has(r))) return false;
  if (STATUS_COLUMNS.some((s) => names.has(s))) return false;
  // the per-line description column (its spelling is not verified): any column beyond the named eight
  return [...names].some((h) => !NAMED.includes(h));
}
