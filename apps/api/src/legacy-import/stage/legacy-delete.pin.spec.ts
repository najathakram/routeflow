import { readdirSync, readFileSync, statSync } from "fs";
import { join, relative, sep } from "path";

/**
 * R-2573 pin: legacy staged rows (documents, lines, issues) are deleted in ONE place, `deleteStagedRowsGuarded` in
 * `stage/batch-removal.ts`: it takes the business lock and keeps rows another live batch skipped documents for. Any other
 * `deleteMany` of those models in legacy-import fails here. A file delete cascades to its rows, so it is allowed only in
 * the two named places below.
 */
const ROOT = join(__dirname, "..");
const ROW_MODELS = ["legacySalesDocument", "legacySalesLine", "legacyImportIssue"];
const HELPER = "stage/batch-removal.ts";
/** `legacyImportFile.deleteMany` is allowed here only. */
const FILE_DELETE_ALLOWED = new Map<string, string>([
  ["stage/legacy-batch.service.ts", "a file whose upload failed: no rows exist yet"],
  [
    "opening-balance/opening-items.service.ts",
    "the opening re-upload replaces its own rows (P10; PR-8 narrows it to the stored link)",
  ],
]);

const walk = (dir: string): string[] =>
  readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    if (statSync(p).isDirectory()) return f === "testing" ? [] : walk(p);
    return /\.ts$/.test(f) && !/\.(spec|test)\.ts$/.test(f) ? [p] : [];
  });

describe("legacy staged rows are deleted only through the guarded helper (R-2573)", () => {
  it("no deleteMany of a staged-row model, or of a file, outside the helper and the two named places", () => {
    const hits: string[] = [];
    for (const f of walk(ROOT)) {
      const rel = relative(ROOT, f).split(sep).join("/");
      if (rel === HELPER) continue;
      const src = readFileSync(f, "utf8");
      for (const m of ROW_MODELS) {
        if (new RegExp(`\\b${m}\\.deleteMany\\b`).test(src)) hits.push(`${rel}: ${m}.deleteMany`);
      }
      if (/\blegacyImportFile\.deleteMany\b/.test(src) && !FILE_DELETE_ALLOWED.has(rel)) {
        hits.push(`${rel}: legacyImportFile.deleteMany`);
      }
    }
    expect(hits).toEqual([]);
  });

  it("the helper still exists and the pin sees it", () => {
    expect(readFileSync(join(ROOT, HELPER), "utf8")).toMatch(
      /export async function deleteStagedRowsGuarded/,
    );
  });
});
