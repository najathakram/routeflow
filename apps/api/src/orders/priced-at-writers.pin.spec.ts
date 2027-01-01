import { readdirSync, readFileSync } from "fs";
import { join, relative } from "path";

/**
 * W-3965: a price is as old as its line unless the line says otherwise (`pricedAt`). So whoever writes another price on a
 * stored line, or copies a line, writes the time too: by name, or through one of the helpers below. A save that deletes a line
 * and makes it again is such a copy; the copier register doesn't list those. A write that says nothing of the time, or whose
 * data can't be read here, is counted with its reason: `path: "<how many>: <why>"`.
 */
const NO_TIME: Record<string, string> = {
  "estimates/estimates.service.ts":
    "2: a new estimate's lines (an estimate line has no such column), and the convert, which sets each line's pricedAt first",
  "import/import.service.ts": "1: new lines from a file",
  "invoices/invoice-customer-move.ts": "1: clears the restriction stamp, no price",
  "invoices/invoice-display-unit.ts": "1: label columns alone",
  "invoices/invoice-line-position.ts": "1: place and levy, no price",
  "invoices/invoice-payments.ts": "1: a new bank fee line",
  "invoices/invoices.service.ts":
    "9: seven times an invoice's lines (typed new, or built with the time by buildInvoiceItemData or duplicate), inPlacePatch's own, and buildPriceAdjustmentUpdates' own",
  "invoices/issued-invoice-edit.ts": "1: place and text of an edit without a figure",
  "invoices/kept-invoice-lines.ts": "1: buildInvoiceItemData's lines, written over the kept rows",
  "invoices/line-discount-share.ts": "1: a discount, no price",
  "invoices/nsf-fee-invoice.ts": "1: a new bank fee line",
  "invoices/order-backsync-lines.ts":
    "2: one built with movedPriceLabel just above, and a count put back, no price",
  "invoices/paid-back-goods.ts": "1: the invoice a row stands on, no price",
  "invoices/partial-invoice-cas.ts": "1: the billed count and a discount, no price",
  "invoices/partial-price-follow.ts": "1: its itemUpdates name the time",
  "invoices/update-from-order.ts":
    "2: place and levy of a kept line, and buildInvoiceItemData's lines",
  "order-templates/order-templates.service.ts":
    "3: a standing order's own lines (no price on them), twice, and the new order made from it",
  "orders/kept-counts.ts": "1: a count put back with its amount and levy, no price",
  "orders/merge-unlisted-lines.ts": "1: a line without a product has no remembered price",
  "orders/order-line-removal.ts":
    "2: a line struck off, and writeLineUpdate, whose two callers name the time",
  "orders/order-merge-fold.ts": "2: the winner's line, built with the time in merge-line-writes.ts",
  "orders/orders.service.ts":
    "9: the lines of a new order (a copied one through sourceTrail), five new lines, one from replace-all-line-build.ts (keepLineDiscount), a note or name alone, and a line struck off",
  "orders/unit-line-edit.ts": "1: a new line sold by a unit",
};
/** The writers whose data is built elsewhere, and what must stand there. */
const BUILT: Array<[file: string, says: RegExp]> = [
  ["estimates/estimates.service.ts", /Object\.assign\(it, \{ pricedAt: est\.items\[idx\]/],
  ["estimates/estimates.service.ts", /createdAt: repriced\(was, it\)\.pricedAt/],
  ["invoices/invoice-edit-plan.ts", /return \{ \.\.\.data, \.\.\.repriced\(row, data\) \}/],
  ["invoices/invoices.service.ts", /pricedAt: pricedAtOf\(li\)/],
  ["invoices/invoices.service.ts", /pricedAt: pricedAtOf\(i\)/],
  ["invoices/order-backsync-lines.ts", /\.\.\.movedPriceLabel\(line, agg, invoices\) \};/],
  ["invoices/partial-price-follow.ts", /pricedAt: f\.pricedAt/],
  ["invoices/price-adjustment-ledger.ts", /\.\.\.repriced\(item, \{ unitPrice: newPrice \}\)/],
  ["orders/change-requests.service.ts", /pricedAt: pricedAtOf\(sourceItem\)/],
  ["orders/line-discounts.ts", /repriced\(held as PricedLine, /],
  [
    "orders/merge-line-writes.ts",
    /pricedAt: pricedAtOf\(c\)[\s\S]*pricedAt: pricedAtOf\(primary\)/,
  ],
  ["orders/orders.service.ts", /\.\.\.\(source \? sourceTrail\(source\)/],
  ["orders/orders.service.ts", /pricedAt: new Date\(\)/],
  [
    "orders/replace-all-line-build.ts",
    /keepLineDiscount\(replaceAllExisting\?\.stored[\s\S]*\.\.\.money/,
  ],
  ["orders/unit-line-edit.ts", /\.\.\.stamp, \.\.\.priced \}\)/],
];

const SRC = join(__dirname, "..");
const LINES =
  /\b(?:orderItem|invoiceItem)\s*\.\s*(?:create|createMany|createManyAndReturn|update|updateMany|upsert)\s*\(/g;
/** Lines written together with their document. */
const NESTED = /\b(?:items|lineItems)\s*:\s*\{(?=\s*(?:create|createMany)\b)/g;
const SALES = /^(estimates|import|invoices|order-templates|orders)\//;
const TIMED =
  /\bpricedAt\b|\.\.\.money\b|\b(?:repriced|sourceTrail|movedPriceLabel|keepLineDiscount)\(/;

const files = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const at = join(dir, e.name);
    if (e.isDirectory()) return e.name === "testing" ? [] : files(at);
    return e.name.endsWith(".ts") && !e.name.endsWith(".spec.ts") ? [at] : [];
  });
const codeOf = (f: string) => readFileSync(f, "utf8").replace(/\/\*[\s\S]*?\*\/|(^|\s)\/\/.*/g, "");

/** How many line writes in this code set a price, or hide what they set, and don't say when it was chosen. */
function priceAlone(code: string, sales = true): number {
  const calls = [...code.matchAll(LINES), ...(sales ? code.matchAll(NESTED) : [])];
  return calls.filter((m) => {
    let end = m.index! + m[0].length;
    for (let depth = 1; depth > 0 && end < code.length; end++)
      depth += "({".includes(code[end]) ? 1 : ")}".includes(code[end]) ? -1 : 0;
    const call = code.slice(m.index!, end);
    const price = /\bunitPrice\b|\.\.\.|\bdata\s*[,}]|\bdata:\s*[^{\s]|\bcreate\s*:\s*[^{[\s]/.test(
      call,
    );
    return price && !TIMED.test(call);
  }).length;
}

describe("whoever writes a line's price says when it was chosen", () => {
  it("every other writer is known, with a reason", () => {
    const found = files(SRC)
      .map((f) => [relative(SRC, f).replace(/\\/g, "/"), codeOf(f)] as const)
      .map(([f, code]) => [f, priceAlone(code, SALES.test(f))] as const)
      .filter(([, n]) => n);
    const reasons = Object.entries(NO_TIME).map(([f, why]) => [f, parseInt(why, 10)]);
    expect(Object.fromEntries(found)).toEqual(Object.fromEntries(reasons));
  });

  it.each(BUILT)("%s builds its lines with the time: %s", (f, says) =>
    expect(codeOf(join(SRC, f))).toMatch(says),
  );

  it.each([
    ["a price alone", "tx.orderItem.update({ where: { id }, data: { unitPrice: 5 } })", 1],
    ["data built elsewhere", "tx.invoiceItem.update({ where: { id }, data })", 1],
    ["a spread", "tx.orderItem.create({ data: { qty, ...rest } })", 1],
    ["lines of a new document", "tx.invoice.create({ data: { items: { create: lines } } })", 1],
    ["both", "tx.orderItem.update({ where: { id }, data: { unitPrice, pricedAt } })", 0],
    ["a helper", "tx.orderItem.update({ data: { unitPrice, ...repriced(held, next) } })", 0],
    ["no price", "tx.orderItem.update({ where: { id: f(li) }, data: { invoicedQty: 2 } })", 0],
  ])("a rogue writer is seen: %s", (_n, code, n) => expect(priceAlone(code)).toBe(n));
});
