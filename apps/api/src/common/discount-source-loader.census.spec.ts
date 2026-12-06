import * as fs from "fs";
import * as path from "path";

/**
 * W-989 census: with the cutover set, `discountModeOf` throws on an order-linked invoice loaded without its order (and on
 * an invoice loaded without its estimate). A loader that misses `DISCOUNT_SOURCE_SELECT` would pass every dark test and fail
 * in production from the deploy (update-from-order.ts did). This spec fails the BUILD instead:
 *   1. every source file that calls `discountModeOf` or a helper that reaches it names `DISCOUNT_SOURCE_SELECT`, or is
 *      listed below with the reason it never loads an invoice itself;
 *   2. in those files, every `invoice.find*` that includes `items` carries `DISCOUNT_SOURCE_SELECT` or the marker comment
 *      `discount-source: exempt (<reason>)` on its line.
 */
const SRC = path.resolve(__dirname, "..");
const ENTRY = /\b(discountModeOf|editedItemsTotals|taxStateOf|totalsFromLines|isPreTaxDoc)\(/;
const SELECT = "DISCOUNT_SOURCE_SELECT";

/** A file that calls the helpers but is handed an already-loaded document (its callers are covered by rule 1 and 2). */
const PURE_CALLERS: Record<string, string> = {
  "common/discount-tax-mode.ts": "defines discountModeOf",
  "common/testing/discount-cutover.ts": "test harness",
  "invoices/invoice-edit-figures.ts":
    "defines editedItemsTotals; takes the loaded invoice from its caller",
  "invoices/stored-tax-state.ts": "defines taxStateOf; takes the loaded invoice from its caller",
  "invoices/resync-plan.ts": "defines isPreTaxDoc; pure over the document it is given",
  "invoices/partial-price-follow.ts": "pure over the order and invoice its caller loaded",
  "invoices/finalize-order-recompute.ts":
    "its loader lives in invoices.service.ts (rule 1 covers it)",
  "invoices/manual-invoice-context.ts": "builds a NEW document (own createdAt, no source)",
  "invoices/invoice-order-match.ts": "pure over rows its caller loaded",
  "orders/order-find-one.ts": "reads the ORDER's own createdAt",
  "orders/order-merge-fold.ts": "reads the winning ORDER's own createdAt",
  "orders/order-totals.ts": "reads the ORDER's own createdAt",
  "estimates/estimates.service.ts": "reads the ESTIMATE's own createdAt (no order link)",
};

function walk(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (/\.ts$/.test(e.name) && !/\.(spec|test)\.ts$/.test(e.name)) out.push(p);
  }
  return out;
}
const rel = (f: string) => path.relative(SRC, f).split(path.sep).join("/");
const callers = walk(SRC).filter((f) => ENTRY.test(fs.readFileSync(f, "utf8")));

describe("W-989 census: every invoice loader feeding the discount mode selects its source", () => {
  it("finds the known callers (guards a vacuous scan)", () => {
    expect(callers.length).toBeGreaterThan(8);
  });

  it.each(callers.map(rel))(
    "%s names DISCOUNT_SOURCE_SELECT or is a listed pure caller",
    (file) => {
      const src = fs.readFileSync(path.join(SRC, file), "utf8");
      if (PURE_CALLERS[file]) return;
      expect({ file, selects: src.includes(SELECT) }).toEqual({ file, selects: true });
    },
  );

  it("every listed pure caller still exists and still calls a helper (no stale exemptions)", () => {
    expect(Object.keys(PURE_CALLERS).filter((f) => !callers.map(rel).includes(f))).toEqual([]);
  });

  it("every invoice loader with items in a non-exempt caller carries the select", () => {
    const bad: string[] = [];
    for (const f of callers.map(rel).filter((x) => !PURE_CALLERS[x])) {
      const src = fs.readFileSync(path.join(SRC, f), "utf8");
      const re = /\.invoice\.find(?:Unique|First|Many)\(/g;
      let m: RegExpExecArray | null;
      while ((m = re.exec(src))) {
        const call = src.slice(m.index, m.index + 600);
        const end = call.search(/\n\s*\}\)/);
        const body = end > 0 ? call.slice(0, end) : call;
        if (!/include:/.test(body) || !/items\b/.test(body)) continue;
        if (body.includes(SELECT) || /discount-source: exempt/.test(body)) continue;
        bad.push(`${f}:${src.slice(0, m.index).split("\n").length}`);
      }
    }
    expect(bad).toEqual([]);
  });
});
