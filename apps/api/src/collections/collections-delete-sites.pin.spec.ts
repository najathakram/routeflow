/**
 * W-2358 pin: every product hard delete of an Invoice or Customer row also deals with the collections rows that point at it.
 * CollectionEntry, InvoiceFollowUpState and CustomerCollectionState hold RESTRICT foreign keys, so a delete site that ignores
 * them dies as a raw P2003 (a 500). Exactly the files in COLLECTIONS_DELETE_SITES carry a delete (predicate: a non-comment
 * line with `invoice.delete(`, `invoice.deleteMany(`, `customer.delete(` or `customer.deleteMany(` under `apps/api/src`,
 * non-spec, outside `/testing/`), and each file calls its collections helper at least once per delete line. A NEW delete
 * site fails here until it is listed and calls a helper. (Scripts are follow-up F1.)
 *
 * Runs in the repo-truth lane (`jest -c jest.repo-truth.config.js`).
 */
import * as fs from "fs";
import * as path from "path";
import { COLLECTIONS_DELETE_SITES } from "./collections-rows-lifecycle";

const API_ROOT = path.resolve(__dirname, "..", "..");
const SRC = path.join(API_ROOT, "src");
const PREDICATE = /\b(invoice|customer)\.(delete|deleteMany)\(/;

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (/\.(ts|tsx|js|mjs|cjs)$/.test(entry.name) && !/\.spec\.[tj]sx?$/.test(entry.name))
      out.push(full);
  }
  return out;
}

const isComment = (line: string) => {
  const t = line.trim();
  return t.startsWith("//") || t.startsWith("*") || t.startsWith("/*");
};
const codeLines = (text: string) => text.split("\n").filter((l) => !isComment(l));
const rel = (file: string) => path.relative(API_ROOT, file).split(path.sep).join("/");

describe("W-2358: every Invoice and Customer delete site handles the collections rows (repo truth)", () => {
  const found = new Map<string, number>();
  for (const file of walk(SRC)) {
    const r = rel(file);
    if (r.includes("/testing/")) continue;
    const n = codeLines(fs.readFileSync(file, "utf8")).filter((l) => PREDICATE.test(l)).length;
    if (n > 0) found.set(r, n);
  }

  it("exactly the listed files delete Invoice or Customer rows (a new site fails until it is listed)", () => {
    expect([...found.keys()].sort()).toEqual(Object.keys(COLLECTIONS_DELETE_SITES).sort());
  });

  it("the module sees the same eight delete statements the record counted", () => {
    expect([...found.values()].reduce((a, b) => a + b, 0)).toBe(8);
  });

  it.each(Object.entries(COLLECTIONS_DELETE_SITES))(
    "%s calls its collections helper at least once per delete line",
    (file, helpers) => {
      const lines = codeLines(fs.readFileSync(path.join(API_ROOT, file), "utf8"));
      const helperCalls = lines.filter((l) =>
        helpers.some((h) => new RegExp(`\\b${h}\\(`).test(l)),
      ).length;
      expect(helperCalls).toBeGreaterThanOrEqual(found.get(file) ?? Infinity);
    },
  );
});
