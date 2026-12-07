import type { LegacySource } from "./decode-stream";
import { LegacyParseError, type LegacyIssue } from "./legacy-issue";

/**
 * W-1437 PR-1 (B1577, C6): the ONE encoding decision for every legacy reader (sales lines and open items).
 * UTF-8 strict first. When that fails, the stored bytes are walked once: a file with no valid multibyte
 * sequence is a Windows-1252 export (read again with the caller's FILE_ENCODING warning); a UTF-8 file whose
 * only bad bytes are stray 0xA0 (a no-break space typed in Windows-1252) is repaired per byte, each with a
 * WARNING naming the line; any other stray byte refuses the file, naming the line. NUL bytes (UTF-16 or
 * binary) are refused on every path. Pure: the caller supplies `open` and the reader.
 */
export const FILE_ENCODING_MESSAGE =
  "The file is not UTF-8, so it was read as Windows-1252 (the Windows code page).";

export type LegacyEncoding = "utf-8" | "windows-1252";

export interface EncodedRead<T> {
  value: T;
  encoding: LegacyEncoding;
  /** One WARNING per repaired stray byte (empty on every other path). */
  issues: LegacyIssue[];
}

const nulRefusal = () =>
  new LegacyParseError(
    "INVALID_UTF8",
    "The file contains NUL bytes (UTF-16 or a binary file), so it was not read. Save it as CSV (UTF-8 or the Windows code page) and upload it again.",
  );

async function* chunksOf(source: LegacySource): AsyncGenerator<Buffer> {
  if (source instanceof Uint8Array) {
    yield Buffer.from(source);
    return;
  }
  for await (const c of source as AsyncIterable<Buffer | Uint8Array | string>) {
    yield typeof c === "string" ? Buffer.from(c, "utf8") : Buffer.from(c);
  }
}

/** Walks UTF-8 bytes across chunks: counts valid multibyte sequences, finds stray 0xA0 and any other bad byte. */
class Utf8Walk {
  private need = 0;
  private pos = 0;
  line = 1;
  multibyte = 0;
  nul = false;
  otherLine: number | null = null;
  strayLines: number[] = [];

  walk(chunk: Buffer, onStray?: (index: number) => void): void {
    for (let i = 0; i < chunk.length; i++, this.pos++) {
      const b = chunk[i]!;
      if (b === 0) this.nul = true;
      if (this.need > 0) {
        if ((b & 0xc0) === 0x80) {
          if (--this.need === 0) this.multibyte++;
          continue;
        }
        this.otherLine ??= this.line; // a lead byte without its continuation bytes
        this.need = 0;
      }
      if (b < 0x80) {
        if (b === 0x0a) this.line++;
      } else if (b >= 0xc2 && b <= 0xdf) this.need = 1;
      else if (b >= 0xe0 && b <= 0xef) this.need = 2;
      else if (b >= 0xf0 && b <= 0xf4) this.need = 3;
      else if (b === 0xa0 && this.pos > 0) {
        this.strayLines.push(this.line); // position 0 is the decoder's own leading-byte strip
        onStray?.(i);
      } else if (b !== 0xa0) this.otherLine ??= this.line;
    }
  }

  finish(): void {
    if (this.need > 0) this.otherLine ??= this.line;
  }
}

/** Each stray 0xA0 becomes the UTF-8 no-break space (C2 A0); every other byte passes through untouched. */
async function* repairStrays(source: LegacySource): AsyncGenerator<Buffer> {
  const w = new Utf8Walk();
  for await (const c of chunksOf(source)) {
    const at: number[] = [];
    w.walk(c, (i) => at.push(i));
    if (at.length === 0) {
      yield c;
      continue;
    }
    const parts: Buffer[] = [];
    let from = 0;
    for (const i of at) {
      parts.push(c.subarray(from, i), Buffer.from([0xc2, 0xa0]));
      from = i + 1;
    }
    parts.push(c.subarray(from));
    yield Buffer.concat(parts);
  }
}

export async function readWithEncodingFallback<T>(
  open: () => Promise<LegacySource>,
  read: (source: LegacySource, encoding: LegacyEncoding) => Promise<T>,
): Promise<EncodedRead<T>> {
  const attempt = async (
    encoding: LegacyEncoding,
    opts: { repair?: boolean; walk?: Utf8Walk } = {},
  ): Promise<T> => {
    const seen = { nul: false };
    const raw = await open();
    const source = opts.repair ? repairStrays(raw) : raw;
    const guarded = (async function* () {
      for await (const c of chunksOf(source)) {
        if (c.includes(0)) seen.nul = true;
        opts.walk?.walk(c);
        yield c;
      }
    })();
    let value: T;
    try {
      value = await read(guarded, encoding);
    } catch (e) {
      if (seen.nul && e instanceof LegacyParseError && e.code === "INVALID_UTF8")
        throw nulRefusal();
      throw e;
    }
    if (seen.nul) throw nulRefusal();
    return value;
  };
  try {
    return { value: await attempt("utf-8"), encoding: "utf-8", issues: [] };
  } catch (e) {
    if (!(e instanceof LegacyParseError) || e.code !== "INVALID_UTF8") throw e;
    if (e.message.includes("NUL")) throw e;
  }
  // The Windows-1252 read doubles as the one scan pass over the whole file (no extra open).
  const w = new Utf8Walk();
  const cp = await attempt("windows-1252", { walk: w });
  w.finish();
  if (w.multibyte === 0) return { value: cp, encoding: "windows-1252", issues: [] };
  if (w.otherLine !== null) {
    throw new LegacyParseError(
      "INVALID_UTF8",
      `The file is UTF-8 but line ${w.otherLine} holds a byte that is not valid UTF-8, so it was not read. Fix that line and upload it again.`,
      w.otherLine,
    );
  }
  const issues: LegacyIssue[] = w.strayLines.map((line) => ({
    severity: "WARNING",
    code: "STRAY_BYTE_REPAIRED",
    message: `A stray byte (0xA0, a Windows-1252 no-break space) on line ${line} of this UTF-8 file was kept as a no-break space.`,
    recordNo: null,
    physicalLine: line,
  }));
  return { value: await attempt("utf-8", { repair: true }), encoding: "utf-8", issues };
}
