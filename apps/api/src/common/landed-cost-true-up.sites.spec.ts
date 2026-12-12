import { readdirSync, readFileSync, statSync } from "fs";
import { join, relative } from "path";

/**
 * W-1483 P5 (SA-1540 3.7): `landedCostTrueUp` is the only reader of PurchaseOrderChargePosting money. A second reader
 * would sum it on another window and the two reports would disagree. The posting writer (P4b) joins this allow list
 * with its own entry when it lands.
 */
const SRC = join(__dirname, "..");
const ALLOWED = new Set([
  "common/landed-cost-true-up.ts",
  "system-config/settings.controller.ts", // financial-data wipe
  "testing/prisma-mock.ts",
  "prisma/tenant-nested-walker.ts",
]);

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) return walk(p);
    return p.endsWith(".ts") && !/\.(spec|test)\.ts$/.test(p) ? [p] : [];
  });
}

describe("W-1483 P5: purchaseOrderChargePosting readers", () => {
  it("only the allow-listed files name the model", () => {
    const hits = walk(SRC)
      .filter((f) => /purchaseOrderChargePosting/i.test(readFileSync(f, "utf8")))
      .map((f) => relative(SRC, f).replace(/\\/g, "/"))
      .filter((f) => !ALLOWED.has(f));
    expect(hits).toEqual([]);
  });

  it("the allow list has no stale entry", () => {
    for (const f of ALLOWED) {
      expect(readFileSync(join(SRC, f), "utf8")).toMatch(/purchaseOrderChargePosting/i);
    }
  });
});
