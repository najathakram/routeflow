import { readdirSync, readFileSync, statSync } from "fs";
import { join, relative } from "path";

/**
 * SA-1540 A3 D4 class pin: every function that writes a negative or compensating PURCHASE row for a purchase order
 * (the PO re-apply through `reversePoReceipts`, the bill revert / un-receive and void through `appendBillReversals`),
 * and the merchandise-bill void, calls `assertPoHasNoPostedCharges` (409 PO_HAS_POSTED_CHARGES, under the PO lock).
 */
const SRC = join(__dirname, "..");
const GUARD = "assertPoHasNoPostedCharges(";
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

describe("SA-1540 A3 D4: PO_HAS_POSTED_CHARGES sites", () => {
  const files = walk(SRC);

  it.each([
    ["inventory/inventory.service.ts", "updatePurchaseOrder"],
    ["vendor-bills/vendor-bills.service.ts", "revertToDraft"],
    ["vendor-bills/vendor-bills.service.ts", "voidBill"],
  ])("T11 %s %s calls the guard (wrong: the change is saved under a live posting)", (file, fn) => {
    const body = methods(readFileSync(join(SRC, file), "utf8")).get(fn);
    expect(body).toBeDefined();
    expect(body).toContain(GUARD);
  });

  it("every method that calls a compensating-PURCHASE writer calls the guard too", () => {
    const missing: string[] = [];
    for (const f of files) {
      const src = readFileSync(f, "utf8");
      if (!WRITERS.test(src)) continue;
      for (const [name, body] of methods(src)) {
        const definesWriter = new RegExp(`^ {2}(?:private )?async ${WRITERS.source}`).test(body);
        if (!definesWriter && count(body, GUARD) < count(body, WRITERS.source)) {
          missing.push(`${relative(SRC, f).replace(/\\/g, "/")}#${name}`);
        }
      }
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
});
