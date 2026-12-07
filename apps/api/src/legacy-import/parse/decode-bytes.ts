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

class NulRefusal extends LegacyParseError {}
const nulRefusal = () =>
  new NulRefusal(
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
  /** Evidence of real UTF-8: a 2-byte pair counts 1 (Windows-1252 makes them by accident), a 3- or 4-byte one counts 3. */
  evidence = 0;
  private seqLen = 0;
  private first = false;
  private lo = 0x80;
  private hi = 0xbf;
  nul = false;
  otherLine: number | null = null;
  strayLines: number[] = [];

  walk(chunk: Buffer, onStray?: (index: number) => void): void {
    for (let i = 0; i < chunk.length; i++, this.pos++) {
      const b = chunk[i]!;
      if (b === 0) this.nul = true;
      if (this.need > 0) {
        const ok = this.first ? b >= this.lo && b <= this.hi : (b & 0xc0) === 0x80;
        this.first = false;
        if (ok) {
          if (--this.need === 0) {
            this.multibyte++;
            this.evidence += this.seqLen >= 3 ? 3 : 1;
          }
          continue;
        }
        this.otherLine ??= this.line; // a lead byte without its continuation bytes
        this.need = 0;
      }
      if (b < 0x80) {
        if (b === 0x0a) this.line++;
      } else if (b >= 0xc2 && b <= 0xf4) {
        this.seqLen = b <= 0xdf ? 2 : b <= 0xef ? 3 : 4;
        this.need = this.seqLen - 1;
        this.first = true;
        // WHATWG second-byte ranges: no overlong (E0, F0), no surrogate (ED), nothing above U+10FFFF (F4)
        [this.lo, this.hi] =
          b === 0xe0
            ? [0xa0, 0xbf]
            : b === 0xed
              ? [0x80, 0x9f]
              : b === 0xf0
                ? [0x90, 0xbf]
                : b === 0xf4
                  ? [0x80, 0x8f]
                  : [0x80, 0xbf];
      } else if (b === 0xa0 && this.pos > 0) {
        // Position 0 is decode-stream.ts stripHead's own leading-0xA0 rule (it owns that byte; keep the two in step).
        this.strayLines.push(this.line);
        onStray?.(i);
      } else if (b !== 0xa0) this.otherLine ??= this.line;
    }
  }

  /** Bytes that are not valid UTF-8 where UTF-8 is expected: stray 0xA0 plus every other bad byte. */
  get badBytes(): number {
    return this.strayLines.length + (this.otherLine === null ? 0 : 1);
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

/**
 * THE decision rule (W-1437 PR-1, B1577): a file that failed strict UTF-8 is read as UTF-8 (stray 0xA0 repaired,
 * any other bad byte refused) ONLY when its valid UTF-8 evidence outweighs its bad bytes twice over. Evidence:
 * a 3- or 4-byte sequence counts 3, a 2-byte pair counts 1, because Windows-1252 makes 2-byte pairs by accident
 * (an accented capital followed by a curly quote, such as C9 92). Everything else, including a file with no UTF-8
 * text and a file where the evidence is thin, is Windows-1252 with a FILE_ENCODING warning, never a refusal.
 */
export function isUtf8WithStrays(w: { evidence: number; badBytes: number }): boolean {
  return w.evidence > 2 * w.badBytes;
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
      if (seen.nul && e instanceof LegacyParseError) throw nulRefusal();
      throw e;
    }
    if (seen.nul) throw nulRefusal();
    return value;
  };
  try {
    return { value: await attempt("utf-8"), encoding: "utf-8", issues: [] };
  } catch (e) {
    if (e instanceof NulRefusal) throw e;
    if (!(e instanceof LegacyParseError) || e.code !== "INVALID_UTF8") throw e;
  }
  // The Windows-1252 read doubles as the one scan pass over the whole file (no extra open).
  const w = new Utf8Walk();
  let cp: T | undefined = await attempt("windows-1252", { walk: w });
  w.finish();
  if (!isUtf8WithStrays(w)) {
    return { value: cp as T, encoding: "windows-1252", issues: [] };
  }
  cp = undefined; // release the discarded result before the repair read holds its own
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
