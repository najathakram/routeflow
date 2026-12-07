import { readSalesFile, type SalesFileResult } from "../adapters/read-sales-file";
import { readWithEncodingFallback } from "../parse/decode-bytes";
import type { LegacySource } from "../parse/decode-stream";

export interface StoredFileRead {
  read: SalesFileResult;
  encoding: "utf-8" | "windows-1252";
}

/**
 * SA-1343 (f), W-1437 PR-1: reads one stored sales file through the one shared decoder (`parse/decode-bytes.ts`):
 * UTF-8 strict, then Windows-1252 for a file with no UTF-8 text in it, a per-byte repair of stray 0xA0 in a UTF-8
 * file, and a refusal of NUL bytes or any other stray byte. `open` is called once per read, so a UTF-8 file is
 * opened exactly once.
 */
export async function readStoredSalesFile(
  open: () => Promise<LegacySource>,
): Promise<StoredFileRead> {
  const { value, encoding, issues } = await readWithEncodingFallback(open, (source, enc) =>
    readSalesFile(source, { encoding: enc }),
  );
  return { read: { ...value, issues: [...issues, ...value.issues] }, encoding };
}
