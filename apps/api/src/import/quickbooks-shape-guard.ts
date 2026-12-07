import { BadRequestException } from "@nestjs/common";
import { parse } from "csv-parse/sync";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { INVOICE_BALANCE_KEYS, INVOICE_STATUS_KEY } from "./invoice-status-keys";
import { looksLikeQuickBooksSalesExport } from "../legacy-import/adapters/qb-sales-signature";

export const QUICKBOOKS_FILE_MESSAGE =
  "QuickBooks files can't be imported on this page. Nothing was imported. Contact support to bring in QuickBooks history.";

/**
 * B1405: the file's own header row (the first non-blank record), read with the importer's CSV options. It is NOT taken
 * from the first data row's keys: with `relax_column_count` a short first row has fewer keys than the header.
 */
function readHeaderRecord(buffer: Buffer): string[] {
  try {
    const first = parse(buffer.toString("utf8"), {
      columns: false,
      to: 1,
      skip_empty_lines: true,
      relax_column_count: true,
      relax_quotes: true,
      trim: true,
      bom: true,
    }) as string[][];
    return first[0] ?? [];
  } catch {
    return []; // an unreadable file is the importer's own problem; the guard only recognises a shape
  }
}

/**
 * True when the header is a QuickBooks sales-export layout the legacy-import signature recognises (it owns the column
 * names; they are never copied here). Every header is trimmed the way legacy-import trims them (String.trim
 * drops a no-break space); a stray U+FFFD (a lone 0xA0) or BOM before the first header is dropped too. This only reads
 * the header to decide, it never changes the data (the stray-byte strip is B1404 and lives in legacy-import).
 */
export function looksLikeQuickBooksSalesFile(headers: readonly string[]): boolean {
  const cleaned = headers.map((h, i) => (i === 0 ? h.replace(/^[\uFEFF\uFFFD]+/, "") : h).trim());
  return looksLikeQuickBooksSalesExport(cleaned);
}

const filled = (v: unknown): boolean => String(v ?? "").trim() !== "";

/**
 * True only when importInvoices will READ a status or a balance from every invoice (its own keys, exact case, a
 * non-blank cell on the invoice's first row). A column the importer ignores, or a blank one, never exempts a file.
 * The bare "Balance" key is left out on purpose: QuickBooks reports carry a running balance under that name, and
 * the importer would take it for a balance due.
 */
function importerReadsStatus(rows: readonly Record<string, unknown>[]): boolean {
  const keys = [INVOICE_STATUS_KEY, ...INVOICE_BALANCE_KEYS.filter((k) => k !== "Balance")];
  const seen = new Set<string>();
  let groups = 0;
  for (const row of rows) {
    const id = String(row["Invoice ID"] ?? "").trim() || String(row["Invoice Number"] ?? "").trim();
    if (!id || seen.has(id)) continue; // the importer groups by this id and reads the first row
    seen.add(id);
    groups++;
    if (!keys.some((k) => filled(row[k]))) return false;
  }
  return groups > 0;
}

/** Throws the coded 400 before any write when the file's header row is a QuickBooks sales-export header. */
export function refuseQuickBooksSalesFile(
  buffer: Buffer,
  rows: readonly Record<string, unknown>[],
): void {
  if (!looksLikeQuickBooksSalesFile(readHeaderRecord(buffer))) return;
  if (importerReadsStatus(rows)) return;
  throw new BadRequestException({
    code: API_ERROR_CODES.IMPORT_QUICKBOOKS_FILE,
    message: QUICKBOOKS_FILE_MESSAGE,
  });
}
