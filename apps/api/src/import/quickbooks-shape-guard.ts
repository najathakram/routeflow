import { BadRequestException } from "@nestjs/common";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { defaultAdapterRegistry } from "../legacy-import/adapters/adapter-registry";

export const QUICKBOOKS_FILE_MESSAGE =
  "This looks like a QuickBooks export. Use Import from QuickBooks (Settings > Move to RouteFlow) instead; nothing was imported.";

/**
 * B1405: true when the file's header row is a QuickBooks sales-export layout the legacy-import adapters recognise (the
 * adapters own the column signature; it is never copied here). A file with a leading stray byte (U+FFFD from a lone
 * 0xA0, a no-break space or a BOM) before the first header is still recognised: this only reads the header to decide,
 * it never changes the data (the stray-byte strip is B1404 and lives in legacy-import).
 */
export function looksLikeQuickBooksSalesFile(headers: readonly string[]): boolean {
  const cleaned = headers.map((h, i) => (i === 0 ? h.replace(/^[﻿ �]+/, "") : h));
  return defaultAdapterRegistry.resolve(cleaned).ok;
}

/** Throws the coded 400 before any write when the parsed CSV rows carry a QuickBooks sales-export header. */
export function refuseQuickBooksSalesFile(rows: readonly Record<string, unknown>[]): void {
  if (rows.length === 0 || !looksLikeQuickBooksSalesFile(Object.keys(rows[0]!))) return;
  throw new BadRequestException({
    code: API_ERROR_CODES.IMPORT_QUICKBOOKS_FILE,
    message: QUICKBOOKS_FILE_MESSAGE,
  });
}
