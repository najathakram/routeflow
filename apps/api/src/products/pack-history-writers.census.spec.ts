import { readdirSync, readFileSync, statSync } from "fs";
import { join, relative } from "path";
import { callBlocks, dataArgKind } from "./tripwire-scan";
import { stripComments } from "./variant-name-census-scan";

/**
 * W-3008: an order line's size is read from its product's pack history, so a pack change that leaves no row, or a row that is
 * later removed, silently puts the wrong goods back on the shelf. Every write to an existing product that names `unitsPerBox`,
 * or whose data the scan cannot see into, sits on one of the two lists below.
 */
const API = join(__dirname, "..", "..");
const REPO = join(API, "..", "..");

function walk(dir: string, out: string[] = []): string[] {
  for (const n of readdirSync(dir)) {
    const f = join(dir, n);
    if (n === "node_modules" || n === "testing" || n === "fixtures") continue;
    if (statSync(f).isDirectory()) walk(f, out);
    else if (/\.[cm]?[jt]s$/.test(n) && !/\.(spec|test|d)\.[cm]?[jt]s$/.test(n)) out.push(f);
  }
  return out;
}
const read = (root: string, dir: string) =>
  walk(join(root, dir)).map((f) => ({
    file: relative(root, f).replace(/\\/g, "/"),
    text: stripComments(readFileSync(f, "utf8")),
  }));
const SRC = read(API, "src");
const ALL = [...SRC, ...read(API, "scripts"), ...read(REPO, "scripts")];

/** Writes that can change a pack: each file records the change before it, through the one helper. */
const RECORDS: Record<string, number> = {
  "src/import/variant-resolution.service.ts": 1,
  "src/products/product-families.service.ts": 1,
  "src/products/products.service.ts": 1,
};
/** Writes the scan cannot see into, that never name a pack. */
const NEVER_A_PACK: Record<string, number> = {
  "src/products/family-price.ts": 1, // prices
  "src/products/product-code-release.ts": 2, // sku, barcode
};

const EDITS = ["update", "updateMany", "updateManyAndReturn", "upsert"];
const packWrites = (text: string) =>
  callBlocks(text, "product", EDITS).filter(
    (b) => /unitsPerBox/.test(b) || dataArgKind(b) !== "literal",
  ).length;

describe("W-3008 census: the pack history", () => {
  it("every write that can change an existing product's pack is listed", () => {
    const found = SRC.map((f) => [f.file, packWrites(f.text)] as const).filter(([, n]) => n > 0);
    expect(Object.fromEntries(found)).toEqual({ ...RECORDS, ...NEVER_A_PACK });
  });

  it.each(Object.keys(RECORDS))("%s records the change", (file) => {
    expect(SRC.find((f) => f.file === file)!.text).toMatch(/\brecordPackChange\(\s*tx\b/);
  });

  it("the files that never write a pack don't name one in a write", () => {
    for (const file of Object.keys(NEVER_A_PACK)) {
      const { text } = SRC.find((f) => f.file === file)!;
      expect(callBlocks(text, "product", EDITS).join()).not.toMatch(/unitsPerBox/);
      expect(text).not.toMatch(/\bdata\.unitsPerBox\s*=/);
    }
  });

  it("a raw SQL pack write records it too: the one script", () => {
    const raw = ALL.filter((f) => /UPDATE\s+"Product"[^;`]*"unitsPerBox"\s*=/.test(f.text));
    expect(raw.map((f) => f.file)).toEqual(["scripts/propose-pack-sizes.mjs"]);
    expect(raw[0].text).toMatch(/INSERT INTO "AuditLog"[\s\S]*product\.pack_changed/);
  });

  it("nothing deletes or rewrites audit rows, so no pack row can go", () => {
    const touches = ALL.filter(
      (f) =>
        callBlocks(f.text, "auditLog", ["delete", "deleteMany", ...EDITS]).length > 0 ||
        /(DELETE\s+FROM|UPDATE|TRUNCATE(\s+TABLE)?)\s+"?AuditLog/i.test(f.text),
    );
    // The pickup email claim updates its own order row, matched by that row's id.
    expect(touches.map((f) => f.file)).toEqual([
      "src/orders/counter-sale/pickup-complete-claim.ts",
    ]);
  });
});
