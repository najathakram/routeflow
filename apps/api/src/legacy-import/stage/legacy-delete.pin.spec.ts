import { readdirSync, readFileSync, statSync } from "fs";
import { join, relative, sep } from "path";

/**
 * R-2573 pin: legacy staged rows (documents, lines, issues) are removed with a `deleteMany` in ONE guarded place, the
 * helper in `stage/batch-removal.ts` (business lock, then the defer check). Any other `deleteMany` of those models in
 * legacy-import fails here unless it is one of the named exceptions below. A file delete cascades to its rows, so it is
 * pinned the same way.
 */
const ROOT = join(__dirname, "..");
const ROW_MODELS = ["legacySalesDocument", "legacySalesLine", "legacyImportIssue"];
const HELPER = "stage/batch-removal.ts";
/** pre-existing (SA-1346 B1); narrowed by the stored link after PR-8, W-1845 */
const ROW_DELETE_EXCEPTIONS = new Map<string, string>([
  [
    "stage/document-upsert.ts",
    "deleteOwnedRows (W-1437 PR-9): the one delete, hands a row that carries another batch's part to that batch first",
  ],
  ["stage/stage-runner.ts", "finish(FAILED): a failed batch discards its rows"],
  [
    "stage/stage-writer.ts",
    "failFile, the stageFile re-run clear, the same-batch DUPLICATE_KEY_CONFLICT delete",
  ],
]);
/** pre-existing; narrowed by the stored link after PR-8, W-1845. `legacyImportFile.deleteMany` is allowed here only. */
const FILE_DELETE_EXCEPTIONS = new Map<string, string>([
  ["stage/legacy-batch.service.ts", "a file whose upload failed: no rows exist yet"],
  ["opening-balance/opening-items.service.ts", "the opening re-upload replaces its own rows (P10)"],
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
        if (ROW_DELETE_EXCEPTIONS.has(rel)) continue;
        if (new RegExp(`\\b${m}\\.deleteMany\\b`).test(src)) hits.push(`${rel}: ${m}.deleteMany`);
      }
      if (/\blegacyImportFile\.deleteMany\b/.test(src) && !FILE_DELETE_EXCEPTIONS.has(rel)) {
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
