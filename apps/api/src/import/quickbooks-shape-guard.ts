import { BadRequestException } from "@nestjs/common";
import { parse } from "csv-parse/sync";
import { API_ERROR_CODES } from "../common/api-error-codes";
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

/** Throws the coded 400 before any write when the file's header row is a QuickBooks sales-export header. */
export function refuseQuickBooksSalesFile(buffer: Buffer): void {
  if (!looksLikeQuickBooksSalesFile(readHeaderRecord(buffer))) return;
  throw new BadRequestException({
    code: API_ERROR_CODES.IMPORT_QUICKBOOKS_FILE,
    message: QUICKBOOKS_FILE_MESSAGE,
  });
}
