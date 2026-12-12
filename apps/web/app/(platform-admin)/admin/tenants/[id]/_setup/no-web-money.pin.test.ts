import { readdirSync, readFileSync } from "fs";
import path from "path";

/**
 * G4 pin: every figure on the Setup screen is decided on the server and printed by the web.
 * Fails on money arithmetic or a plan-key literal anywhere under `_setup/` (subfolders included; non-test,
 * non-fixture files). Money words match inside identifiers, so camelCase names (`unitPrice`, `planPriceCents`) count.
 */
const MONEY = "(?:price|monthly|annual|total|amount|cents|tax|qty|fee|cost|balance|discount)";
const OP = "[-+*/]";
const BEFORE = new RegExp(`\\w*${MONEY}\\w*[!)\\]]*\\s*${OP}\\s*[\\w(]`, "i");
const AFTER = new RegExp(`[\\w)\\]!]\\s*${OP}\\s*\\w*${MONEY}`, "i");
const PLAN_KEY =
  /["'`](LITE|STARTER|TEAM|BUSINESS|PROFESSIONAL|GROWTH|SCALE|CORE|ALL_IN|ENTERPRISE|ESSENTIALS)["'`]/i;
const HELPERS = /\b(roundMoney|toFixed|parseFloat|Math\.(round|floor|ceil))\b|@routeflow\/pricing/;

const strip = (src: string) =>
  src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");

/** Quoted text emptied, template text emptied, `${...}` expressions kept. */
const blankText = (src: string) =>
  src
    .replace(/"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'/g, '""')
    .replace(/`([^`]*)`/g, (_m, body: string) =>
      (body.match(/\$\{[^}]*\}/g) ?? []).map((e) => e.slice(2, -1)).join(" ; "),
    );

/** What is wrong with one source text ([] = clean). */
export function moneyViolations(source: string): string[] {
  const src = strip(source);
  const out: string[] = [];
  // Text inside quotes is not arithmetic ("price-total/amount", a URL path); `${...}` expressions still count.
  const code = blankText(src);
  if (BEFORE.test(code) || AFTER.test(code)) out.push("money arithmetic");
  if (HELPERS.test(src)) out.push("money helper");
  if (PLAN_KEY.test(src)) out.push("plan-key literal");
  return out;
}

function walk(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) return walk(full);
    return /\.(ts|tsx)$/.test(e.name) && !/\.(test|fixtures)\./.test(e.name) ? [full] : [];
  });
}

const files = walk(__dirname);

describe("no web money in _setup/ (guard)", () => {
  it("has files to scan", () => {
    expect(files.length).toBeGreaterThan(5);
  });

  it.each(files.map((f) => path.relative(__dirname, f)))(
    "%s has no money arithmetic and no plan-key literal",
    (f) => {
      expect(moneyViolations(readFileSync(path.join(__dirname, f), "utf8"))).toEqual([]);
    },
  );

  it.each([
    "const x = unitPrice * qty;",
    "const x = `${unitPrice * qty}`;",
    "const x = qty * planPrice;",
    "const x = subtotal + tax;",
    "const x = pricing.override.monthly! * 12;",
    "const x = Number(pricing.monthly) * 12;",
    "const x = planPriceCents / 100;",
    'const k = "GROWTH";',
    "const x = total.toFixed(2);",
  ])("the pin catches: %s", (probe) => {
    expect(moneyViolations(probe)).not.toEqual([]);
  });

  it.each([
    "const label = `${planName} · ${eachMonth}`;",
    "const n = rows.length - 1;",
    'const href = "/admin/billing/pricing";',
    "const url = `/platform-admin/tenants/${id}/billing/pricing`;",
    "const a = 'price-total/amount';",
  ])("the pin lets plain printing through: %s", (ok) => {
    expect(moneyViolations(ok)).toEqual([]);
  });
});
