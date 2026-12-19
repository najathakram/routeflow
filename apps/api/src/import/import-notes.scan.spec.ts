/**
 * W-2410: every import warning goes through `addNote` (import-notes.ts), so every one carries a next step.
 * Scans the import module's own source, subfolders included: no raw warning write anywhere else, no `next:` written
 * outside import-notes.ts, and every `next:` literal in import-notes.ts is a real sentence (3 words or more, never a
 * bare "Try again." / "Contact support.").
 */
import * as fs from "fs";
import * as path from "path";

const DIR = __dirname;
const NOTES_FILE = "import-notes.ts";
const MIN_NEXT_WORDS = 3;
const RAW_WARNING = /[A-Za-z]*[wW]arnings\??\.(push|unshift|splice)\(|[wW]arnings:\s*\[[^\]]/g;
const NEXT_PROP = /(?:[{,]|^)[ \t]*next[ \t]*:/gm;
const BARE = /^(try again|please try again|contact support)\.?$/i;

const rawWarningHits = (text: string) => text.match(RAW_WARNING) ?? [];
const nextPropHits = (text: string) => text.match(NEXT_PROP) ?? [];

function walk(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return walk(p);
    return p.endsWith(".ts") && !/\.(spec|test)\.ts$/.test(p) ? [p] : [];
  });
}

const sources = walk(DIR);
const isNotesFile = (p: string) => path.relative(DIR, p) === NOTES_FILE;
const rel = (p: string) => path.relative(DIR, p);

describe("import notes (W-2410)", () => {
  it("walks the import folder and its subfolders", () => {
    expect(sources.some(isNotesFile)).toBe(true);
    expect(sources.length).toBeGreaterThan(10);
  });

  it("no import warning is written outside addNote", () => {
    const raw = sources
      .filter((f) => !isNotesFile(f))
      .flatMap((f) => rawWarningHits(fs.readFileSync(f, "utf8")).map(() => rel(f)));
    expect(raw).toEqual([]);
  });

  it("no next step is written outside import-notes.ts", () => {
    const inline = sources
      .filter((f) => !isNotesFile(f))
      .flatMap((f) => nextPropHits(fs.readFileSync(f, "utf8")).map(() => rel(f)));
    expect(inline).toEqual([]);
  });

  it("every next step in import-notes.ts is a full sentence", () => {
    const text = fs.readFileSync(path.join(DIR, NOTES_FILE), "utf8");
    const nexts = [...text.matchAll(/next:\s*(?:"([^"]*)"|`([^`]*)`)/g)].map((m) => m[1] ?? m[2]);
    expect(nexts.length).toBeGreaterThan(10);
    const bad = nexts.filter(
      (n) => n.trim().split(/\s+/).length < MIN_NEXT_WORDS || BARE.test(n.trim()),
    );
    expect(bad).toEqual([]);
  });

  describe("the matchers catch the ways round the door", () => {
    it.each([
      'warnings.push("x");',
      "r.warnings?.push(`x`);",
      'rowWarnings.push("x");',
      'sink.warnings.unshift("x");',
      'warnings.splice(0, 0, "x");',
      'return { warnings: ["z"] };',
    ])("flags %s", (line) => {
      expect(rawWarningHits(line)).toHaveLength(1);
    });

    it.each([
      'IN.addNote(sink, { text: "x", next: "" });',
      'rowNotes.push({ text: "x", next: "Ok." });',
    ])("flags an inline next step: %s", (line) => {
      expect(nextPropHits(line)).toHaveLength(1);
    });

    it("leaves an empty list and a plain read alone", () => {
      expect(rawWarningHits("const w = { warnings: [] }; return sink.warnings.length;")).toEqual(
        [],
      );
    });
  });
});
