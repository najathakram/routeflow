import { readdirSync, readFileSync, statSync } from "fs";
import { join, relative } from "path";

/**
 * W-1483 P5 (SA-1540 3.7): `landedCostTrueUp` is the only reader of PurchaseOrderChargePosting money. A second reader
 * would sum it on another window and the two reports would disagree. The posting writer (P4b) joins this allow list
 * with its own entry when it lands. SA-1540 A3 (R-3230 note 1): a read through a relation names no model, so the pin
 * also matches the money fields and the relation names (`chargePostings`, a `postings:` select).
 */
const READS =
  /purchaseOrderChargePosting|\btoCogs\b|\btoOpenOrders\b|\bchargePostings\b|\bpostings\s*:/i;
const SRC = join(__dirname, "..");
const ALLOWED = new Set([
  "common/landed-cost-true-up.ts",
  "inventory/landed-cost-posting.ts", // the P4b posting writer and the D4 guard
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
      .filter((f) => READS.test(readFileSync(f, "utf8")))
      .map((f) => relative(SRC, f).replace(/\\/g, "/"))
      .filter((f) => !ALLOWED.has(f));
    expect(hits).toEqual([]);
  });

  it("the allow list has no stale entry", () => {
    for (const f of ALLOWED) {
      expect(readFileSync(join(SRC, f), "utf8")).toMatch(READS);
    }
  });

  it.each([
    "db.purchaseOrderItem.findMany({ select: { chargePostings: { select: { toCogs: true } } } })",
    "db.purchaseOrderChargeAllocation.findMany({ select: { postings: { select: { toCogs: true } } } })",
    "tx.product.findFirst({ include: { chargePostings: true } })",
    "const { toOpenOrders } = row;",
  ])(
    "T22: a read through a relation or a money field is caught: %s (wrong: the pin passes)",
    (src) => {
      expect(READS.test(src)).toBe(true);
    },
  );
});

/** SA-1540 A3 D3: a negative LANDED_COST row is the reversal's alone; its one caller is the posting core's write (P4b-2). */
describe("SA-1540 A3 D3: landedReversal callers", () => {
  it("no file but the writer and the posting core names landedReversal, and the core sets it once", () => {
    const hits = walk(SRC)
      .filter((f) => /\blandedReversal\b/.test(readFileSync(f, "utf8")))
      .map((f) => relative(SRC, f).replace(/\\/g, "/"))
      .filter(
        (f) => f !== "inventory/stock-movements.ts" && f !== "inventory/landed-cost-posting.ts",
      );
    expect(hits).toEqual([]);
    const core = readFileSync(join(SRC, "inventory/landed-cost-posting.ts"), "utf8");
    expect(core.match(/\blandedReversal\b/g)).toHaveLength(1);
  });
});
