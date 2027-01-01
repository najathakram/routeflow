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
const SELECT = "DISCOUNT_SOURCE_SELECT";
/** The helpers that reach discountModeOf. Wrappers are also DERIVED below: every export of a file that calls discountModeOf. */
const KNOWN = [
  "discountModeOf",
  "editedItemsTotals",
  "taxStateOf",
  "totalsFromLines",
  "isPreTaxDoc",
  "issuedRecomputeOf",
  "guardItemsEditTaxState",
  "editedOrderTotals",
];

/** A file that calls the helpers but is handed an already-loaded document (its callers are covered by rule 1 and 2). */
const PURE_CALLERS: Record<string, string> = {
  "common/discount-tax-mode.ts": "defines discountModeOf",
  "common/testing/discount-cutover.ts": "test harness",
  "invoices/invoice-edit-figures.ts":
    "defines editedItemsTotals; takes the loaded invoice from its caller",
  "invoices/stored-tax-state.ts": "defines taxStateOf; takes the loaded invoice from its caller",
  "invoices/finalize-order-recompute.ts":
    "its loader lives in invoices.service.ts (rule 1 covers it)",
  "invoices/issued-edit-verdict.ts":
    "asks invoice-edit-figures only which lines are pay-out lines; reads no mode",
  "invoices/manual-invoice-context.ts": "builds a NEW document (own createdAt, no source)",
  "invoices/invoice-line-name.ts": "reads the ORDER's own createdAt",
  "invoices/line-discount-share.ts": "asks only whether the customer is exempt; reads no mode",
  "invoices/order-backsync-lines.ts": "asks only whether the customer is exempt; reads no mode",
  "invoices/order-discount-share.ts": "reads the ORDER's own createdAt",
  "orders/delivered-line-correction.ts":
    "hands the order's id to unbilledDiscount, which reads the ORDER's own createdAt",
  // W-2900: each hands the order (or its id) to kept-counts, which reads the ORDER's own createdAt
  "orders/kept-counts.ts":
    "reads the ORDER's own createdAt; its invoice read asks only whether a visit rebuilds the draft",
  "orders/testing/kept-counts-world.ts": "test harness",
  "orders/deliver-again.ts": "hands the order's id to kept-counts",
  "orders/order-ship-state.ts": "hands the order's id to kept-counts",
  "routes/reopen-stop-credit.ts": "hands the order's id to kept-counts",
  "invoices/undo-draft-rebuild.ts": "hands the order's id to kept-counts",
  "invoices/whole-sale-draft-guard.ts":
    "asks kept-counts only for the lines' counts; reads no mode",
  "orders/order-find-one.ts": "reads the ORDER's own createdAt",
  "orders/order-merge-fold.ts": "reads the winning ORDER's own createdAt",
  "orders/order-totals.ts": "reads the ORDER's own createdAt",
  "orders/unit-line-edit.ts": "reads the ORDER's own createdAt",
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
const ALL = walk(SRC);
const derived = new Set(KNOWN);
for (const f of ALL) {
  const src = fs.readFileSync(f, "utf8");
  if (!/\bdiscountModeOf\(/.test(src)) continue;
  for (const m of src.matchAll(/export (?:async )?function (\w+)|export const (\w+) = /g)) {
    derived.add(m[1] ?? m[2]);
  }
}
derived.delete("DISCOUNT_SOURCE_SELECT");
const ENTRY = new RegExp(String.raw`(?<![\w.])(?:${[...derived].join("|")})\(`);
const callers = ALL.filter((f) => ENTRY.test(fs.readFileSync(f, "utf8")));

describe("W-989 census: every invoice loader feeding the discount mode selects its source", () => {
  it("finds the known callers (guards a vacuous scan)", () => {
    expect(callers.length).toBeGreaterThan(8);
  });

  it.each(callers.map(rel))(
    "%s names DISCOUNT_SOURCE_SELECT or is a listed pure caller",
    (file) => {
      const src = fs.readFileSync(path.join(SRC, file), "utf8");
      if (PURE_CALLERS[file]) return;
      const ok = src.includes(SELECT) || /discount-source: exempt \(/.test(src);
      expect({ file, selectsOrExempt: ok }).toEqual({ file, selectsOrExempt: true });
    },
  );

  it("every listed pure caller still exists and still calls a helper (no stale exemptions)", () => {
    expect(Object.keys(PURE_CALLERS).filter((f) => !callers.map(rel).includes(f))).toEqual([]);
  });

  it("every invoice loader (include or select) with items in a non-exempt caller carries the select", () => {
    const bad: string[] = [];
    let read = 0;
    for (const f of callers.map(rel).filter((x) => !PURE_CALLERS[x])) {
      const src = fs.readFileSync(path.join(SRC, f), "utf8");
      const re = /\.invoice\.find(?:Unique|First|Many)\(/g;
      let m: RegExpExecArray | null;
      while ((m = re.exec(src))) {
        const body = callBody(src, m.index);
        if (!/(include|select):/.test(body) || !/items\b/.test(body)) continue;
        read++;
        const sourced =
          body.includes(SELECT) || /order:\s*\{\s*select:\s*\{\s*createdAt/.test(body);
        if (sourced || /discount-source: exempt/.test(body)) continue;
        bad.push(`${f}:${src.slice(0, m.index).split(String.fromCharCode(10)).length}`);
      }
    }
    expect(read).toBeGreaterThanOrEqual(1); // a rule that read no loader is vacuous
    expect(bad).toEqual([]);
  });

  it("every order loader written with `select:` in a non-exempt caller reads createdAt", () => {
    const bad: string[] = [];
    let read = 0;
    for (const f of callers.map(rel).filter((x) => !PURE_CALLERS[x])) {
      const src = fs.readFileSync(path.join(SRC, f), "utf8");
      const re = /\.order\.find(?:Unique|First|Many)\(/g;
      let m: RegExpExecArray | null;
      while ((m = re.exec(src))) {
        const body = callBody(src, m.index);
        if (!/\bselect:/.test(body) || /\binclude:/.test(body)) continue; // include returns every scalar
        read++;
        if (/createdAt/.test(body) || /discount-source: exempt/.test(body)) continue;
        bad.push(`${f}:${src.slice(0, m.index).split(String.fromCharCode(10)).length}`);
      }
    }
    expect(read).toBeGreaterThanOrEqual(1); // a rule that read no loader is vacuous
    expect(bad).toEqual([]);
  });
});

/** The text of one call: from its opening paren to the matching close (string-naive, enough for loader shapes). */
function callBody(src: string, at: number): string {
  const open = src.indexOf("(", at);
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === "(") depth++;
    else if (src[i] === ")" && --depth === 0) return src.slice(open, i + 1);
  }
  return src.slice(open);
}

describe("W-989 census: every new-document create stores the instant its mode was read at", () => {
  // file -> how many documents it creates (each takes `stampDiscountMode()` and writes `createdAt: discountStamp.createdAt`)
  const CREATE_SITES: Record<string, number> = {
    "orders/orders.service.ts": 1,
    "invoices/invoices.service.ts": 2,
    "estimates/estimates.service.ts": 1,
    "order-templates/order-templates.service.ts": 1,
  };
  it.each(Object.entries(CREATE_SITES))("%s: %i stamp(s), each written as createdAt", (file, n) => {
    const src = fs.readFileSync(path.join(SRC, file), "utf8");
    const count = (needle: string) => src.split(needle).length - 1;
    expect({
      stamps: count("stampDiscountMode()"),
      createdAt: count("createdAt: discountStamp.createdAt"),
      modes: count("discountBase: discountStamp.discountMode"),
      bareNow: count("newDocumentDiscountMode("),
    }).toEqual({ stamps: n, createdAt: n, modes: n, bareNow: 0 });
  });
});

describe("W-989 census: scripts and the build layout", () => {
  const REPO = path.resolve(SRC, "../../..");
  /** Every script that names the mode helpers or the cutover constant, and why it is safe with the constant set. */
  const SCRIPTS: Record<string, string> = {
    "apps/api/scripts/backfill-b294-order-line-taxrate.mjs":
      "refuses to run while the cutover is set (backfill-b294-w989-refusal.spec.ts)",
    "apps/api/scripts/report-b1043-stale-tax-state.mjs":
      "reads the mode from an explicit createdAt (the order's, else the invoice's); no loader relation needed",
    "apps/api/scripts/report-standard-refund-tax-shortfall.mjs":
      "reads the mode from an explicit createdAt (orderCreatedAt, else the invoice's); no loader relation needed",
  };
  const scriptHits = (dir: string): string[] => {
    const out: string[] = [];
    const walkScripts = (d: string) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) {
          if (e.name !== "node_modules") walkScripts(p);
        } else if (/\.(mjs|cjs|js|ts)$/.test(e.name)) {
          const t = fs.readFileSync(p, "utf8");
          if (/discountModeOf|DISCOUNT_PRE_TAX_FROM|discountTaxBaseOf|stampDiscountMode/.test(t))
            out.push(path.relative(REPO, p).split(path.sep).join("/"));
        }
      }
    };
    walkScripts(path.join(REPO, dir));
    return out;
  };

  it("every script that reads the discount mode is listed with its reason (a new one fails until reviewed)", () => {
    const found = [...scriptHits("apps/api/scripts"), ...scriptHits("scripts")].sort();
    expect(found).toEqual(Object.keys(SCRIPTS).sort());
  });

  it("no .ts file sits at the api root: it would join `nest build` and move dist/main.js to dist/src/main.js (the report scripts read dist/invoices/*.js)", () => {
    const rootTs = fs
      .readdirSync(path.resolve(SRC, ".."))
      .filter((f) => /\.ts$/.test(f) && !/\.d\.ts$/.test(f));
    expect(rootTs).toEqual(["prisma.config.ts"]);
  });
});
