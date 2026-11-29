import { readSalesFile, type SalesFileResult } from "../adapters/read-sales-file";
import type { LegacySource } from "../parse/decode-stream";
import { LegacyParseError } from "../parse/legacy-issue";

export interface StoredFileRead {
  read: SalesFileResult;
  encoding: "utf-8" | "windows-1252";
}

const nulRefusal = () =>
  new LegacyParseError(
    "INVALID_UTF8",
    "The file contains NUL bytes (UTF-16 or a binary file), so it was not read. Save it as CSV (UTF-8 or the Windows code page) and upload it again.",
  );

/** Passes every chunk through and notes a NUL byte on the way. */
async function* watchForNul(
  source: LegacySource,
  seen: { nul: boolean },
): AsyncGenerator<Buffer | Uint8Array | string> {
  for await (const chunk of source as AsyncIterable<Buffer | Uint8Array | string>) {
    if (typeof chunk === "string" ? chunk.includes("\0") : chunk.includes(0)) seen.nul = true;
    yield chunk;
  }
}

/**
 * SA-1343 (f): reads one stored sales file. UTF-8 first (strict). Only when the bytes are not valid UTF-8 is the stored file
 * opened a second time and read once as windows-1252, the code page of most QuickBooks Desktop exports. A file with NUL
 * bytes is refused either way (UTF-16 or binary: windows-1252 decodes any byte, so it would turn them into garbage).
 * `open` is called once per read, so a UTF-8 file is opened exactly once.
 */
export async function readStoredSalesFile(
  open: () => Promise<LegacySource>,
): Promise<StoredFileRead> {
  const seen = { nul: false };
  const attempt = async (encoding: "utf-8" | "windows-1252"): Promise<SalesFileResult> => {
    seen.nul = false;
    const read = await readSalesFile(watchForNul(await open(), seen), { encoding });
    if (seen.nul) throw nulRefusal();
    return read;
  };
  try {
    return { read: await attempt("utf-8"), encoding: "utf-8" };
  } catch (e) {
    if (!(e instanceof LegacyParseError)) throw e;
    if (seen.nul) throw nulRefusal();
    if (e.code !== "INVALID_UTF8") throw e;
  }
  return { read: await attempt("windows-1252"), encoding: "windows-1252" };
}
