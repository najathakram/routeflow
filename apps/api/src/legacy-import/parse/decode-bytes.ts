import type { LegacySource } from "./decode-stream";
import { LegacyParseError, type LegacyIssue } from "./legacy-issue";

/**
 * W-1437 PR-1 (B1577, C6): the ONE encoding decision for every legacy reader (sales lines and open items).
 * A file that is strictly valid UTF-8 with no hidden C1 control character is UTF-8, no warning (a BOM is stripped
 * by the decoder). Any other file is read two ways and `chooseLegacyReading` picks; nothing is guessed silently:
 * either the two readings are identical, or one of them is shown. NUL bytes (UTF-16, binary) are refused on every
 * path. Pure: the caller supplies `open` and the reader.
 */
export const FILE_ENCODING_MESSAGE =
  "The file is not UTF-8, so it was read as Windows-1252 (the Windows code page).";

export type LegacyEncoding = "utf-8" | "windows-1252";

export interface EncodedRead<T> {
  value: T;
  encoding: LegacyEncoding;
  /** STRAY_BYTE_REPAIRED per line and/or one ENCODING_CHECK; empty when nothing is in doubt. */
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

const MAX_SHOWN_LINES = 10;
const ROLL_BEFORE = 40;
const ROLL_AFTER = 30;
const CP1252 = new TextDecoder("windows-1252");
const asUtf8 = new Map<number, Buffer>();
/** One invalid byte, read as its Windows-1252 character, in UTF-8. */
const repairedByte = (b: number): Buffer => {
  let r = asUtf8.get(b);
  if (!r) asUtf8.set(b, (r = Buffer.from(CP1252.decode(Uint8Array.of(b)), "utf8")));
  return r;
};

export interface LineDifference {
  line: number;
  windows1252: string;
  utf8: string;
}

interface LineSet {
  total: number;
  shown: LineDifference[];
}

/**
 * Streams UTF-8 bytes across chunks. Every invalid byte (a lone continuation byte, an overlong or surrogate
 * sequence, a lead byte without its continuations) is decoded on its own as Windows-1252: that is reading (b),
 * UTF-8 repaired per byte. It also records, per line, what differs between reading (a), Windows-1252, and (b):
 * a line differs exactly when it holds a valid multibyte sequence (invalid bytes read the same in both). Compare
 * is by line over the whole line; only the DISPLAYED window around the first sequence is bounded.
 */
class Utf8Sanitizer {
  private pending: number[] = [];
  private lo = 0x80;
  private hi = 0xbf;
  private pos = 0;
  private roll: number[] = [];
  private snap: number[] | null = null;
  private after = 0;
  private lineLen = 0;
  private lineInvalid = 0;
  private lineSeq = false;
  private lineC1 = false;
  line = 1;
  bom = false;
  nul = false;
  /** Lines holding a valid multibyte sequence (the lines where reading (a) and (b) differ). */
  differing: LineSet = { total: 0, shown: [] };
  /** Lines holding a valid C1 control character (U+0080-U+009F), even in strictly valid UTF-8. */
  controls: LineSet = { total: 0, shown: [] };
  /** Lines in either of the two sets above: every line a person must look at when no BOM decides. */
  check: LineSet = { total: 0, shown: [] };
  /** Lines holding at least one invalid byte, with the count of bytes. */
  invalidLines: { total: number; shown: { line: number; count: number }[] } = {
    total: 0,
    shown: [],
  };

  constructor(
    private readonly collect: boolean,
    private readonly track = true,
  ) {}

  push(chunk: Buffer): Buffer {
    const out = this.collect ? Buffer.allocUnsafe(chunk.length * 3 + 8) : null;
    let o = 0;
    const emit = (b: number) => {
      if (out) out[o++] = b;
    };
    const emitInvalid = (b: number) => {
      this.lineInvalid++;
      if (b === 0x81 || b === 0x8d || b === 0x8f || b === 0x90 || b === 0x9d) this.markControl();
      if (out) o += repairedByte(b).copy(out, o);
    };
    for (let i = 0; i < chunk.length; i++, this.pos++) {
      const b = chunk[i]!;
      this.lineLen++;
      this.rollIn(b);
      if (b === 0) this.nul = true;
      if (this.pending.length > 0) {
        const ok = this.pending.length === 1 ? b >= this.lo && b <= this.hi : (b & 0xc0) === 0x80;
        if (ok) {
          this.pending.push(b);
          if (this.pending.length === this.need(this.pending[0]!)) {
            this.complete(this.pending, emit);
            this.pending = [];
          }
          continue;
        }
        // the lead byte and any continuation bytes read so far were never a sequence: each is invalid alone
        for (const p of this.pending) emitInvalid(p);
        this.pending = [];
      }
      if (b < 0x80) {
        emit(b);
        if (b === 0x0a) this.endLine(false);
      } else if (b >= 0xc2 && b <= 0xf4) {
        this.pending = [b];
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
      } else if (b === 0xa0 && this.pos === 0) {
        // decode-stream.ts stripHead owns a leading 0xA0 (it removes it); keep the two in step.
        emit(b);
      } else {
        emitInvalid(b);
      }
    }
    return out ? out.subarray(0, o) : Buffer.alloc(0);
  }

  /** Ends the file: a lead byte left without its continuation bytes is invalid, and the last line closes. */
  finish(): Buffer {
    const out = Buffer.alloc(this.pending.length * 3);
    let o = 0;
    for (const p of this.pending) {
      this.lineInvalid++;
      if (this.collect) o += repairedByte(p).copy(out, o);
    }
    this.pending = [];
    if (this.lineLen > 0) this.endLine(true);
    return out.subarray(0, o);
  }

  private need(lead: number): number {
    return lead <= 0xdf ? 2 : lead <= 0xef ? 3 : 4;
  }

  private complete(bytes: number[], emit: (b: number) => void): void {
    for (const b of bytes) emit(b);
    if (
      this.pos - (bytes.length - 1) === 0 &&
      bytes[0] === 0xef &&
      bytes[1] === 0xbb &&
      bytes[2] === 0xbf
    ) {
      this.bom = true; // the BOM is not text: it differs in no line
      return;
    }
    if (bytes[0] === 0xc2 && bytes[1]! <= 0x9f) this.markControl();
    if (!this.lineSeq) {
      this.lineSeq = true;
      if (!this.snap) this.startWindow();
    }
  }

  private startWindow(): void {
    this.snap = this.roll.slice();
    this.after = ROLL_AFTER;
  }

  /** A hidden control character (U+0080-U+009F) on this line: the display window is taken at the first one. */
  private markControl(): void {
    if (this.lineC1) return;
    this.lineC1 = true;
    this.startWindow();
  }

  private rollIn(b: number): void {
    this.roll.push(b);
    if (this.roll.length > ROLL_BEFORE) this.roll.shift();
    if (this.snap && this.after > 0) {
      if (b === 0x0a || b === 0x0d) this.after = 0;
      else {
        this.snap.push(b); // bytes after the first sequence join the display window
        this.after--;
      }
    }
  }

  private show(set: LineSet, line: number): void {
    set.total++;
    if (set.shown.length >= MAX_SHOWN_LINES || !this.snap) return;
    const raw = Buffer.from(this.snap);
    const repair = new Utf8Sanitizer(true, false);
    const utf8 = Buffer.concat([repair.push(raw), repair.finish()]).toString("utf8");
    const visible = (t: string) =>
      [...t]
        .map((c) => {
          const n = c.charCodeAt(0);
          return n >= 0x80 && n <= 0x9f
            ? `<U+${n.toString(16).toUpperCase().padStart(4, "0")}>`
            : c;
        })
        .join("");
    set.shown.push({ line, windows1252: visible(CP1252.decode(raw)), utf8: visible(utf8) });
  }

  private endLine(last: boolean): void {
    if (!this.track) {
      this.line += last ? 0 : 1;
      return;
    }
    if (this.lineSeq) this.show(this.differing, this.line);
    if (this.lineC1) this.show(this.controls, this.line);
    if (this.lineSeq || this.lineC1) this.show(this.check, this.line);
    if (this.lineInvalid > 0) {
      this.invalidLines.total++;
      if (this.invalidLines.shown.length < MAX_SHOWN_LINES) {
        this.invalidLines.shown.push({ line: this.line, count: this.lineInvalid });
      }
    }
    this.roll = [];
    this.snap = null;
    this.after = 0;
    this.lineLen = 0;
    this.lineInvalid = 0;
    this.lineSeq = false;
    this.lineC1 = false;
    if (!last) this.line++;
  }
}

/** The reading (b) as a byte stream: each invalid byte becomes its Windows-1252 character, in UTF-8. */
async function* repairInvalid(source: LegacySource, s: Utf8Sanitizer): AsyncGenerator<Buffer> {
  for await (const c of chunksOf(source)) {
    const out = s.push(c);
    if (out.length > 0) yield out;
  }
  const tail = s.finish();
  if (tail.length > 0) yield tail;
}

export type LegacyReading = "windows-1252" | "windows-1252-with-check" | "utf-8-repaired";

/**
 * THE rule for a file that is not strictly valid UTF-8 (owner-ruled, W-1437 PR-1). Two readings exist:
 * (a) Windows-1252 and (b) UTF-8 with every invalid byte decoded alone as Windows-1252.
 *  - A UTF-8 BOM decides: "utf-8-repaired" (reading b; STRAY_BYTE_REPAIRED once per line that really had a byte
 *    repaired). No Windows-1252 pass is needed, so the file is opened twice, not three times.
 *  - No BOM, and the readings are identical on every line (no line holds a valid multibyte sequence):
 *    "windows-1252", FILE_ENCODING only.
 *  - No BOM, and they differ: "windows-1252-with-check", read as (a) with one ENCODING_CHECK showing the lines.
 * An ENCODING_CHECK for a hidden control character (U+0080 to U+009F) is raised on every path, BOM or not; it
 * names the line of the control. STRAY_BYTE_REPAIRED is only for a byte that was actually repaired.
 * No reading is refused, and no count or threshold decides anything.
 */
export function chooseLegacyReading(scan: {
  bom: boolean;
  differingLines?: number;
}): LegacyReading {
  if (scan.bom) return "utf-8-repaired";
  return scan.differingLines === 0 ? "windows-1252" : "windows-1252-with-check";
}

/** The excerpt is centred on a visible control character when there is one, else on the first difference. */
const snippet = (a: string, b: string): [string, string] => {
  let i = b.indexOf("<U+"); // in the UTF-8 reading: Windows-1252 mojibake makes controls of its own
  if (i < 0) {
    i = 0;
    while (i < a.length && i < b.length && a[i] === b[i]) i++;
  }
  const from = Math.max(0, i - 12);
  return [a.slice(from, i + 24), b.slice(from, i + 24)];
};

function encodingCheckIssue(set: LineSet, why: string): LegacyIssue {
  const shown = set.shown.map((d) => {
    const [w, u] = snippet(d.windows1252, d.utf8);
    return `line ${d.line}: ${JSON.stringify(w)} as Windows-1252, ${JSON.stringify(u)} as UTF-8`;
  });
  const count =
    set.total > set.shown.length
      ? `${set.total} lines read differently; first ${set.shown.length} shown`
      : `${set.total} line${set.total === 1 ? "" : "s"} read differently`;
  return {
    severity: "WARNING",
    code: "ENCODING_CHECK",
    message: `${why} ${count}: ${shown.join("; ")}.`,
    recordNo: null,
    physicalLine: set.shown[0]?.line ?? null,
  };
}

const NOT_UTF8 =
  "This file is not valid UTF-8 and could be read two ways. It was read as Windows-1252.";
const CONTROLS =
  "This file holds hidden control characters (U+0080 to U+009F) once read, which are almost always Windows-1252 punctuation.";

function strayIssues(w: Utf8Sanitizer): LegacyIssue[] {
  const issues: LegacyIssue[] = w.invalidLines.shown.map(({ line, count }) => ({
    severity: "WARNING",
    code: "STRAY_BYTE_REPAIRED",
    message: `${count} stray byte${count === 1 ? "" : "s"} on line ${line} of this UTF-8 file ${count === 1 ? "was" : "were"} kept as ${count === 1 ? "its" : "their"} Windows-1252 character${count === 1 ? "" : "s"}.`,
    recordNo: null,
    physicalLine: line,
  }));
  const more = w.invalidLines.total - w.invalidLines.shown.length;
  if (more > 0) {
    issues.push({
      severity: "WARNING",
      code: "STRAY_BYTE_REPAIRED",
      message: `${more} more lines of this UTF-8 file had stray bytes kept as their Windows-1252 characters; first ${w.invalidLines.shown.length} shown.`,
      recordNo: null,
      physicalLine: null,
    });
  }
  return issues;
}

export async function readWithEncodingFallback<T>(
  open: () => Promise<LegacySource>,
  read: (source: LegacySource, encoding: LegacyEncoding) => Promise<T>,
): Promise<EncodedRead<T>> {
  const attempt = async (
    encoding: LegacyEncoding,
    opts: { repair?: Utf8Sanitizer; scan?: Utf8Sanitizer } = {},
  ): Promise<T> => {
    const seen = { nul: false };
    const raw = await open();
    const source = opts.repair ? repairInvalid(raw, opts.repair) : raw;
    const guarded = (async function* () {
      for await (const c of chunksOf(source)) {
        if (c.includes(0)) seen.nul = true;
        opts.scan?.push(c);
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
  const first = new Utf8Sanitizer(false);
  try {
    const value = await attempt("utf-8", { scan: first });
    first.finish();
    if (first.controls.total === 0) return { value, encoding: "utf-8", issues: [] };
    // Strictly valid UTF-8 that holds a C1 control character is not plain text: a BOM keeps UTF-8, otherwise
    // the Windows-1252 reading is used; either way the lines are shown.
    if (first.bom) {
      return { value, encoding: "utf-8", issues: [encodingCheckIssue(first.controls, CONTROLS)] };
    }
    // no BOM: the whole file is re-read as Windows-1252, so EVERY line that changes is counted and named
    return {
      value: await attempt("windows-1252"),
      encoding: "windows-1252",
      issues: [encodingCheckIssue(first.check, CONTROLS)],
    };
  } catch (e) {
    if (e instanceof NulRefusal) throw e;
    if (!(e instanceof LegacyParseError) || e.code !== "INVALID_UTF8") throw e;
  }
  if (chooseLegacyReading({ bom: first.bom }) === "utf-8-repaired") {
    const rs = new Utf8Sanitizer(true);
    const value = await attempt("utf-8", { repair: rs });
    return {
      value,
      encoding: "utf-8",
      issues: [
        ...strayIssues(rs),
        ...(rs.controls.total > 0 ? [encodingCheckIssue(rs.controls, CONTROLS)] : []),
      ],
    };
  }
  // The Windows-1252 reading (master's behaviour) doubles as the one scan pass over the whole file.
  const w = new Utf8Sanitizer(false);
  const cp = await attempt("windows-1252", { scan: w });
  w.finish();
  const reading = chooseLegacyReading({ bom: false, differingLines: w.differing.total });
  if (reading === "windows-1252") {
    const issues = w.controls.total > 0 ? [encodingCheckIssue(w.controls, CONTROLS)] : [];
    return { value: cp, encoding: "windows-1252", issues };
  }
  return {
    value: cp,
    encoding: "windows-1252",
    issues: [encodingCheckIssue(w.check, NOT_UTF8)],
  };
}
