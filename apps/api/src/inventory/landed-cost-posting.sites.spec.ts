import { readdirSync, readFileSync, statSync } from "fs";
import { join, relative } from "path";

/**
 * SA-1540 A3 D4 class pin: every function that writes a negative or compensating PURCHASE row for a purchase order
 * (the PO re-apply through `reversePoReceipts`, the bill revert / un-receive and void through `appendBillReversals`),
 * and the merchandise-bill void, calls `assertPoHasNoPostedCharges` (409 PO_HAS_POSTED_CHARGES, under the PO lock).
 */
const SRC = join(__dirname, "..");
/** The guard, or the bill service's one wrapper around it (R-3311 new-clones: one helper, not three blocks). */
const GUARD = /\bassert(?:Bill)?PoHasNoPostedCharges\(/;
const WRITERS = /\b(reversePoReceipts|appendBillReversals)\(/;

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) return walk(p);
    return p.endsWith(".ts") && !/\.(spec|test)\.ts$/.test(p) ? [p] : [];
  });
}

/** Class-member bodies by name: from any two-space member start (async or not, static, get/set, arrow property) to the next. */
function methods(src: string): Map<string, string> {
  const out = new Map<string, string>();
  const re =
    /^ {2}(?:(?:private|public|protected|static|readonly|async|get|set)\s+)*(\w+)\s*(?:[(<]|=\s*(?:async\s*)?\()/gm;
  const starts = [...src.matchAll(re)];
  starts.forEach((m, i) => {
    const end = i + 1 < starts.length ? (starts[i + 1].index as number) : src.length;
    out.set(m[1], src.slice(m.index as number, end));
  });
  return out;
}
const count = (s: string, needle: string | RegExp) =>
  typeof needle === "string"
    ? s.split(needle).length - 1
    : (s.match(new RegExp(needle, "g")) ?? []).length;

/** Methods calling a compensating-PURCHASE writer more often than the guard (the writer definitions themselves excluded). */
function unguarded(src: string): string[] {
  return [...methods(src)]
    .filter(([, body]) => !new RegExp(`^ {2}(?:private )?async ${WRITERS.source}`).test(body))
    .filter(([, body]) => count(body, GUARD) < count(body, WRITERS))
    .map(([name]) => name);
}

describe("SA-1540 A3 D4: PO_HAS_POSTED_CHARGES sites", () => {
  it("R-3311 M4: a method that calls appendBillReversals with no guard is flagged (wrong: the pin cannot fail)", () => {
    const src =
      "  async revert(tx) {\n    await this.appendBillReversals(tx, bill);\n  }\n  async ok(tx) {\n    await assertPoHasNoPostedCharges(tx);\n    await this.appendBillReversals(tx, bill);\n  }\n";
    expect(unguarded(src)).toEqual(["revert"]);
  });

  const files = walk(SRC);

  it.each([
    ["inventory/inventory.service.ts", "updatePurchaseOrder"],
    ["vendor-bills/vendor-bills.service.ts", "revertToDraft"],
    ["vendor-bills/vendor-bills.service.ts", "voidBill"],
  ])("T11 %s %s calls the guard (wrong: the change is saved under a live posting)", (file, fn) => {
    const body = methods(readFileSync(join(SRC, file), "utf8")).get(fn);
    expect(body).toBeDefined();
    expect(body).toMatch(GUARD);
  });

  it("every method that calls a compensating-PURCHASE writer calls the guard too", () => {
    const missing: string[] = [];
    for (const f of files) {
      const src = readFileSync(f, "utf8");
      if (!WRITERS.test(src)) continue;
      for (const name of unguarded(src))
        missing.push(`${relative(SRC, f).replace(/\\/g, "/")}#${name}`);
    }
    expect(missing).toEqual([]);
  });

  it("voidBill guards both branches, the reversal branch and the no-stock branch (R-3311 S3b)", () => {
    const body = methods(
      readFileSync(join(SRC, "vendor-bills/vendor-bills.service.ts"), "utf8"),
    ).get("voidBill") as string;
    expect(count(body, GUARD)).toBe(2);
  });

  it("the splitter sees a non-async member, so a writer call there is not hidden in the method above it", () => {
    const src =
      "  async a() {\n    guard();\n  }\n  revert(tx) {\n    return this.appendBillReversals(tx);\n  }\n";
    expect([...methods(src).keys()]).toEqual(["a", "revert"]);
  });

  it("the files that build PURCHASE rows are the known set (a new PO-reversing writer must join the pin)", () => {
    const hits = files
      .filter((f) => /type:\s*MovementType\.PURCHASE/.test(readFileSync(f, "utf8")))
      .map((f) => relative(SRC, f).replace(/\\/g, "/"))
      .sort();
    expect(hits).toEqual([
      "inventory/inventory.service.ts",
      "inventory/landed-cost-posting.ts",
      "inventory/sale-movement.ts",
      "products/products.service.ts",
      "vendor-bills/vendor-bills.service.ts",
    ]);
  });
  it("W-1483 P4b-3: every caller of postLandedProduct passes chunkProductIds (R-3311 S2: one lock statement per chunk)", () => {
    const callers = files.filter((f) => /\bpostLandedProduct\(/.test(readFileSync(f, "utf8")));
    expect(callers.length).toBeGreaterThan(0);
    for (const f of callers) {
      const src = readFileSync(f, "utf8").replace(/export async function postLandedProduct\(/, "");
      expect(count(src, /\bpostLandedProduct\(/)).toBe(count(src, /\bchunkProductIds:/));
    }
  });
  it("R-3317: settleLandedCharge locks the chunk's products before its first stock or Product read", () => {
    const src = readFileSync(join(SRC, "inventory/landed-cost-posting.ts"), "utf8");
    const body = src.slice(src.indexOf("export async function settleLandedCharge"));
    const lock = body.indexOf("lockProductsForStock(");
    expect(lock).toBeGreaterThan(-1);
    expect(lock).toBeLessThan(body.indexOf("sameDayReceipt("));
    expect(lock).toBeLessThan(body.indexOf("assertLandedPeriodOpen("));
  });
});
