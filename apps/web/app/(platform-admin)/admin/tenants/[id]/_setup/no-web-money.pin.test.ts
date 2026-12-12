import { readdirSync, readFileSync } from "fs";
import path from "path";

/**
 * G4 pin: every figure on the Setup screen is decided on the server and printed by the web.
 * Fails on money arithmetic or a plan-key literal inside `_setup/` (non-test, non-fixture files).
 */
const files = readdirSync(__dirname).filter(
  (f) => /\.(ts|tsx)$/.test(f) && !/\.(test|fixtures)\./.test(f),
);
const strip = (src: string) =>
  src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");

describe("no web money in _setup/ (guard)", () => {
  it("has files to scan", () => {
    expect(files.length).toBeGreaterThan(5);
  });

  it.each(files)("%s has no money arithmetic and no plan-key literal", (f) => {
    const src = strip(readFileSync(path.join(__dirname, f), "utf8"));
    expect(src).not.toMatch(/\b(roundMoney|toFixed|parseFloat|Math\.(round|floor|ceil))\b/);
    expect(src).not.toMatch(/@routeflow\/pricing/);
    expect(src).not.toMatch(/\b(monthly|annual|price|amount|total|cents)\w*\s*[-+*/]\s*[\w(]/i);
    expect(src).not.toMatch(/[\w)]\s*[-+*/]\s*(monthly|annual|price|amount|total|cents)\b/i);
    expect(src).not.toMatch(
      /["'`](LITE|STARTER|TEAM|BUSINESS|PROFESSIONAL|GROWTH|SCALE|CORE|ALL_IN|ENTERPRISE|ESSENTIALS)["'`]/i,
    );
  });
});
