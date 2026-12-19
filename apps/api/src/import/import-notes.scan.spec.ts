/**
 * W-2410: every import warning goes through `addNote` (import-notes.ts), so every one carries a next step.
 * Scans the import module's own source: no raw warning push anywhere else, and every `next:` literal in
 * import-notes.ts is a real sentence (3 words or more, never a bare "Try again." / "Contact support.").
 */
import * as fs from "fs";
import * as path from "path";

const DIR = __dirname;
const NOTES_FILE = "import-notes.ts";
const MIN_NEXT_WORDS = 3;
const RAW_WARNING = /warnings(?:\?)?\.push\(|warnings: \[[^\]]/g;
const BARE = /^(try again|please try again|contact support)\.?$/i;

const sources = fs
  .readdirSync(DIR)
  .filter((f) => f.endsWith(".ts") && !/\.(spec|test)\.ts$/.test(f));

describe("import notes (W-2410)", () => {
  it("no import warning is pushed outside addNote", () => {
    const raw = sources
      .filter((f) => f !== NOTES_FILE)
      .flatMap((f) => {
        const hits = fs.readFileSync(path.join(DIR, f), "utf8").match(RAW_WARNING) ?? [];
        return hits.map(() => f);
      });
    expect(raw).toEqual([]);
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
});
