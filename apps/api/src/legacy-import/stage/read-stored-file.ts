import { readSalesFile, type SalesFileResult } from "../adapters/read-sales-file";
import type { DateOrder } from "../parse/parse-date";
import { readWithEncodingFallback } from "../parse/decode-bytes";
import type { LegacySource } from "../parse/decode-stream";

export interface StoredFileRead {
  read: SalesFileResult;
  encoding: "utf-8" | "windows-1252";
}

/**
 * SA-1343 (f), W-1437 PR-1: reads one stored sales file through the one shared decoder (`parse/decode-bytes.ts`).
 * Strict UTF-8 is read once. Anything else is read as Windows-1252, or as UTF-8 with each bad byte repaired when a
 * BOM says UTF-8, and the issues name every line where the two readings differ. Nothing is refused for its
 * encoding except NUL bytes. `open` is called once per read, so a clean UTF-8 file is opened exactly once.
 */
export async function readStoredSalesFile(
  open: () => Promise<LegacySource>,
  opts: { dateOrder?: DateOrder } = {},
): Promise<StoredFileRead> {
  const { value, encoding, issues } = await readWithEncodingFallback(open, (source, enc) =>
    readSalesFile(source, { encoding: enc, dateOrder: opts.dateOrder }),
  );
  return { read: { ...value, issues: [...issues, ...value.issues] }, encoding };
}
