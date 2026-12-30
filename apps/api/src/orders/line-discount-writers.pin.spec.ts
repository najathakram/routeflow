import { readdirSync, readFileSync } from "fs";
import { join, relative } from "path";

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
  "same-size-lines.ts": "1: compares two amounts, writes nothing",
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

/**
 * Whoever writes an order line's amount writes its discount (`lineDiscount`, always in full). A write that doesn't, or whose
 * data can't be read here, is counted below with its reason: `path: "<how many>: <why>"`.
 */
const AMOUNT_ALONE: Record<string, string> = {
  "apps/api/prisma/seed.ts": "1: a dev seed, made-up lines without a discount",
  "apps/api/scripts/demo-seed.js": "1: the demo seed, made-up lines without a discount",
  "apps/api/scripts/e2e-seed.js": "2: the browser tests' seed puts its own made-up lines back",
  "apps/api/scripts/merge-pending-orders.js":
    "2: a one-time local backfill that refuses the live system; it adds quantities at the plain price, as it always did",
  "apps/api/src/invoices/finalize-order-recompute.ts":
    "1: strikes off a line its bill dropped; back on the bill, the line has its discount again",
  "apps/api/src/invoices/order-backsync-lines.ts":
    "2: the line's price and count follow its bills; its discount stays, and both amounts are worked out less it",
  "apps/api/src/invoices/order-backsync.ts":
    "2: the same sync; its new line stays empty and is read from its invoice row",
  "apps/api/src/invoices/line-discount-share.ts":
    "1: a typed discount; its data is lessDiscount's, which holds both",
  "apps/api/src/invoices/partial-invoice-cas.ts":
    "1: writes invoicedQty; the spread is what it compares",
  "apps/api/src/orders/order-line-removal.ts":
    "2: STRUCK_OFF names both; writeLineUpdate writes what its two callers built (unit-line-build.ts, a swapped product)",
  "apps/api/src/orders/order-merge-fold.ts":
    "2: the merge's update, built in merge-line-writes.ts with both",
  "apps/api/src/orders/orders.service.ts":
    "7: six new lines or lines rebuilt with both (replace-all-line-build.ts), and a note or name alone",
  "apps/api/src/orders/unit-line-edit.ts": "1: a new line built in unit-line-build.ts with both",
};

const REPO = join(__dirname, "../../../..");
const WRITE =
  /\borderItem\s*\.\s*(create|createMany|createManyAndReturn|update|updateMany|upsert)\s*\(/g;

const files = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const at = join(dir, e.name);
    if (e.isDirectory())
      return ["node_modules", "dist", "testing", "migrations"].includes(e.name) ? [] : files(at);
    return /\.(ts|js|mjs|cjs)$/.test(e.name) && !e.name.endsWith(".spec.ts") ? [at] : [];
  });

/** How many order line writes in this code set an amount, or hide what they set, without naming the discount. */
export function amountAlone(raw: string): number {
  const code = raw.replace(/\/\*[\s\S]*?\*\/|(^|\s)\/\/.*/g, "");
  return [...code.matchAll(WRITE)].filter((m) => {
    let end = m.index! + m[0].length;
    for (let depth = 1; depth > 0 && end < code.length; end++)
      depth += code[end] === "(" ? 1 : code[end] === ")" ? -1 : 0;
    const call = code.slice(m.index!, end);
    const amount = /\bsubtotal\b|\.\.\.|\bdata\s*[,}]|\bdata:\s*[^{\s]/.test(call);
    return amount && !/\blineDiscount\b|\b(less|keepLine)Discount\(|\.\.\.money\b/.test(call);
  }).length;
}

describe("whoever writes an order line's amount writes its discount", () => {
  it("every other writer is known, with a reason", () => {
    const found = ["apps/api/src", "apps/api/scripts", "apps/api/prisma", "scripts"]
      .flatMap((r) => files(join(REPO, r)))
      .map((f) => [relative(REPO, f).replace(/\\/g, "/"), amountAlone(readFileSync(f, "utf8"))])
      .filter(([, n]) => n);
    const reasons = Object.entries(AMOUNT_ALONE).map(([f, why]) => [f, parseInt(why, 10)]);
    expect(found.sort()).toEqual(reasons.sort());
  });

  it.each([
    ["an amount alone", "tx.orderItem.update({ where: { id }, data: { subtotal: 5 } })", 1],
    ["data built elsewhere", "tx.orderItem.update({ where: { id }, data })", 1],
    ["a spread", "tx.orderItem.create({ data: { qty, ...rest } })", 1],
    ["both", "tx.orderItem.update({ where: { id }, data: { subtotal, lineDiscount } })", 0],
    ["no amount", "tx.orderItem.update({ where: { id: f(li) }, data: { invoicedQty: 2 } })", 0],
  ])("a rogue writer is seen: %s", (_n, code, n) => expect(amountAlone(code)).toBe(n));
});
