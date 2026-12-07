import type { LegacySource } from "./decode-stream";
import { LegacyParseError, type LegacyIssue } from "./legacy-issue";

/**
 * W-1437 PR-1 (B1577, C6): the ONE encoding decision for every legacy reader (sales lines and open items).
 * Strict UTF-8 first (a BOM is stripped by the decoder). When that fails the rule is `chooseLegacyReading`; no
 * threshold, no counting: nothing is guessed silently. NUL bytes (UTF-16 or binary) are refused on every path.
 * Pure: the caller supplies `open` and the reader.
 */
export const FILE_ENCODING_MESSAGE =
  "The file is not UTF-8, so it was read as Windows-1252 (the Windows code page).";

export type LegacyEncoding = "utf-8" | "windows-1252";

export interface EncodedRead<T> {
  value: T;
  encoding: LegacyEncoding;
  /** STRAY_BYTE_REPAIRED per repaired byte, or one ENCODING_CHECK; empty when UTF-8 was clean or only 1252 fits. */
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

const MAX_CHECK_LINES = 10;
const MAX_LINE_BYTES = 2000;

export interface LineDifference {
  line: number;
  windows1252: string;
  utf8: string;
}

/**
 * Walks UTF-8 bytes across chunks: finds lone 0xA0 bytes and any other invalid byte, notes a BOM, and for each
 * line with a byte above 0x7F records how the two readings (Windows-1252, UTF-8 with the lone 0xA0 repaired)
 * differ, up to MAX_CHECK_LINES lines.
 */
class Utf8Walk {
  private need = 0;
  private pos = 0;
  private first = false;
  private lo = 0x80;
  private hi = 0xbf;
  private head: number[] = [];
  private lineBytes: number[] = [];
  private lineStrays: number[] = [];
  private lineHigh = false;
  line = 1;
  nul = false;
  otherLine: number | null = null;
  strayLines: number[] = [];
  differences: LineDifference[] = [];

  get bom(): boolean {
    return this.head[0] === 0xef && this.head[1] === 0xbb && this.head[2] === 0xbf;
  }

  walk(chunk: Buffer, onStray?: (index: number) => void): void {
    for (let i = 0; i < chunk.length; i++, this.pos++) {
      const b = chunk[i]!;
      if (this.pos < 3) this.head.push(b);
      if (b === 0) this.nul = true;
      if (this.need > 0) {
        const ok = this.first ? b >= this.lo && b <= this.hi : (b & 0xc0) === 0x80;
        this.first = false;
        if (ok) {
          this.need--;
          this.keep(b);
          continue;
        }
        this.otherLine ??= this.line; // a lead byte without its continuation bytes
        this.need = 0;
      }
      if (b < 0x80) {
        this.keep(b);
        if (b === 0x0a) this.endLine();
      } else if (b >= 0xc2 && b <= 0xf4) {
        this.need = b <= 0xdf ? 1 : b <= 0xef ? 2 : 3;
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
        this.keep(b);
      } else if (b === 0xa0 && this.pos > 0) {
        // Position 0 is decode-stream.ts stripHead's own leading-0xA0 rule (it owns that byte; keep the two in step).
        this.strayLines.push(this.line);
        this.lineStrays.push(this.lineBytes.length);
        this.keep(b);
        onStray?.(i);
      } else {
        if (b !== 0xa0) this.otherLine ??= this.line;
        this.keep(b);
      }
    }
  }

  private keep(b: number): void {
    if (b >= 0x80) this.lineHigh = true;
    if (this.lineBytes.length < MAX_LINE_BYTES) this.lineBytes.push(b);
  }

  /** Compares the two readings of the line just finished (only while fewer than MAX_CHECK_LINES are known). */
  private endLine(): void {
    if (this.lineHigh && this.differences.length < MAX_CHECK_LINES) {
      const raw = Buffer.from(this.lineBytes);
      const parts: Buffer[] = [];
      let from = 0;
      for (const at of this.lineStrays) {
        parts.push(raw.subarray(from, at), Buffer.from([0xc2]));
        from = at;
      }
      parts.push(raw.subarray(from));
      const utf8 = Buffer.concat(parts).toString("utf8").trim();
      const windows1252 = new TextDecoder("windows-1252").decode(raw).trim();
      if (utf8 !== windows1252) this.differences.push({ line: this.line, windows1252, utf8 });
    }
    this.lineBytes = [];
    this.lineStrays = [];
    this.lineHigh = false;
    this.line++;
  }

  finish(): void {
    if (this.need > 0) this.otherLine ??= this.line;
    if (this.lineBytes.length > 0) {
      this.line--; // the last line has no newline: endLine counts it under its own number
      this.endLine();
    }
  }

  /** The only bytes that are not valid UTF-8 are lone 0xA0 (a no-break space typed in Windows-1252). */
  get onlyLoneA0(): boolean {
    return this.otherLine === null && this.strayLines.length > 0;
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

export type LegacyReading = "windows-1252" | "windows-1252-with-check" | "utf-8-repaired";

/**
 * THE rule for a file that is not strictly valid UTF-8 (owner-ruled, W-1437 PR-1). Strict UTF-8 never gets here.
 *  - Only a Windows-1252 reading exists (any invalid byte other than a lone 0xA0): "windows-1252", FILE_ENCODING,
 *    never a refusal.
 *  - Both exist (the ONLY invalid bytes are lone 0xA0): a UTF-8 BOM decides "utf-8-repaired" (STRAY_BYTE_REPAIRED
 *    naming each line). Without a BOM the file is read as Windows-1252 and an ENCODING_CHECK issue shows up to
 *    10 lines where the two readings differ, each value in both readings; when no line differs, no check is needed.
 */
export function chooseLegacyReading(scan: {
  onlyLoneA0: boolean;
  bom: boolean;
  differences: readonly LineDifference[];
}): LegacyReading {
  if (!scan.onlyLoneA0) return "windows-1252";
  if (scan.bom) return "utf-8-repaired";
  return scan.differences.length > 0 ? "windows-1252-with-check" : "windows-1252";
}

const snippet = (a: string, b: string): [string, string] => {
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  const from = Math.max(0, i - 12);
  return [a.slice(from, i + 24), b.slice(from, i + 24)];
};

function encodingCheckIssue(diffs: readonly LineDifference[]): LegacyIssue {
  const shown = diffs.map((d) => {
    const [w, u] = snippet(d.windows1252, d.utf8);
    return `line ${d.line}: "${w}" as Windows-1252, "${u}" as UTF-8`;
  });
  return {
    severity: "WARNING",
    code: "ENCODING_CHECK",
    message: `This file is not valid UTF-8 and could be read two ways. It was read as Windows-1252. Check these lines (up to ${MAX_CHECK_LINES}) that differ between the two readings: ${shown.join("; ")}.`,
    recordNo: null,
    physicalLine: diffs[0]!.line,
  };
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
  // The Windows-1252 reading (master's behaviour) doubles as the one scan pass over the whole file.
  const w = new Utf8Walk();
  let cp: T | undefined = await attempt("windows-1252", { walk: w });
  w.finish();
  const reading = chooseLegacyReading(w);
  if (reading === "windows-1252") return { value: cp, encoding: "windows-1252", issues: [] };
  if (reading === "windows-1252-with-check") {
    return { value: cp, encoding: "windows-1252", issues: [encodingCheckIssue(w.differences)] };
  }
  cp = undefined; // release the discarded result before the repair read holds its own
  const issues: LegacyIssue[] = w.strayLines.map((line) => ({
    severity: "WARNING",
    code: "STRAY_BYTE_REPAIRED",
    message: `A stray byte (0xA0, a Windows-1252 no-break space) on line ${line} of this UTF-8 file was kept as a no-break space.`,
    recordNo: null,
    physicalLine: line,
  }));
  return { value: await attempt("utf-8", { repair: true }), encoding: "utf-8", issues };
}
