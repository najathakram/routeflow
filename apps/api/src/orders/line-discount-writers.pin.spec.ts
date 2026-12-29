import { readdirSync, readFileSync } from "fs";
import { join } from "path";

/**
 * W-3647: an order line's discount lives in its stored amount, so a writer that works the amount out again from price and
 * quantity drops it. Lines are rewritten through `keepLineDiscount`; a new caller here needs a reason.
 */
const NO_DISCOUNT_TO_KEEP: Record<string, string> = {
  "buyer-merge-pricing.ts": "2: the merge takes the discounts off after (merge-line-writes.ts)",
  "buyer-replace-keep.ts": "1: compares two prices, writes nothing",
  "line-discounts.ts": "1: keepLineDiscount itself",
  "orders.service.ts": "8: new lines, and lines without a stored one",
  "product-free-units.ts": "1: its two callers take the discount off after",
};

it("order lines are rewritten through keepLineDiscount", () => {
  const found = readdirSync(__dirname)
    .filter((f) => f.endsWith(".ts") && !f.endsWith(".spec.ts"))
    .map((f) => {
      const code = readFileSync(join(__dirname, f), "utf8").replace(/\/\*[\s\S]*?\*\/|\/\/.*/g, "");
      return [f, code.split("computeLineSubtotal(").length - 1] as const;
    })
    .filter(([, n]) => n > 0);
  const reasons = Object.entries(NO_DISCOUNT_TO_KEEP).map(([f, why]) => [f, parseInt(why, 10)]);
  expect(found).toEqual(reasons);
});
