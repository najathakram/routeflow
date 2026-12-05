import * as fs from "fs";
import * as path from "path";

/**
 * R-1126 (B1246): the price a buyer is shown and charged on a self-serve screen is ONE rule, `buyerShownPrice` in
 * units-prices-v2.ts: the customer-layer price, else `effectiveBuyerPrice` over the tier, the list and the remembered
 * sticky price. B1246 was one inline copy (the dashboard tiles) falling behind the others, so no file outside the helper
 * may compose the rule again: `effectiveBuyerPrice(` is called only in units-prices-v2.ts.
 */
const SRC = path.resolve(__dirname, "..");
const HELPER = "orders/units-prices-v2.ts";

const walk = (dir: string): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === "node_modules" ? [] : walk(p);
    return /\.ts$/.test(e.name) && !/\.spec\.ts$/.test(e.name) ? [p] : [];
  });

/** Comments dropped, so a `{@link effectiveBuyerPrice}` or a note cannot trip or hide the scan. */
const code = (text: string) =>
  text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
const CALL = /\beffectiveBuyerPrice\s*\(/;

describe("buyerShownPrice is the one buyer price composition (R-1126)", () => {
  it("no file outside units-prices-v2.ts calls effectiveBuyerPrice", () => {
    const callers = walk(SRC)
      .filter((f) => CALL.test(code(fs.readFileSync(f, "utf8"))))
      .map((f) => path.relative(SRC, f).split(path.sep).join("/"));
    expect(callers.filter((f) => f !== HELPER)).toEqual([]);
    expect(callers).toEqual([HELPER]);
  });

  it("the scan is live: an inline composition hits, a comment does not", () => {
    expect(CALL.test(code("const x = pc.layer(p)?.price ?? effectiveBuyerPrice(a, b, c);"))).toBe(
      true,
    );
    expect(CALL.test(code("// effectiveBuyerPrice(a, b, c)\n/* effectiveBuyerPrice(a) */"))).toBe(
      false,
    );
  });
});
