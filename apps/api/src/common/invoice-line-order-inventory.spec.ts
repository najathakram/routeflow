import * as fs from "fs";
import * as path from "path";

/**
 * SA-1058 MUST 2: the inventory of every API file that takes lines off an invoice object. A person sees
 * invoice lines in ONE order (`invoiceLinesInOrder`: the stored position, else the SA-1058 A-Z fallback), so a
 * file that reads them is either a copy a person sees, which calls the helper, or it has a stated reason. A new file reading `inv.items` turns this
 * red until it is placed here on purpose.
 *
 * Source pin, comments ignored. The call sites run for real in invoice-line-order.db.spec.ts.
 */

const SRC = path.resolve(__dirname, "..");
const READS_LINES = /\b(?:inv|invoice|snapshot)\??\.items\b/;

/** The copies a person reads. Each calls the helper; the number is how many times. */
const SHOWN: Record<string, number> = {
  "invoices/invoice-find-one.ts": 1, // W-1898: findOne, the screen and the buyer's copy (moved verbatim out of invoices.service.ts)
  "invoices/invoice-pdf.service.ts": 1, // the PDF and every emailed copy of it
  "invoices/invoice-email-payload.ts": 2, // the send email's table and the reminder's
  "orders/packing-slip-data.ts": 1, // IF-6a: a slip printed from an invoice (R-893)
};

/** Reads lines, shows no list of its own. */
const NOT_SHOWN: Record<string, string> = {
  "analytics/analytics.service.ts": "sums",
  "bookkeeping/bookkeeping.service.ts": "posts journal lines",
  "common/invoiced-sales.ts": "sums",
  "common/returned-cost.ts": "sums a returned product's charged cost; shows no list",
  "common/staff-only-fields.ts": "projects the array it receives, in order",
  "credit-notes/credit-notes.service.ts":
    "headroom spreads in [createdAt, id]: money, never re-sort",
  "credit-notes/line-credit-headroom.ts": "headroom, as above",
  "inventory/landed-cost-posting.ts":
    "sums a product's invoiced pieces per order (landed-cost k); shows no list",
  "customers/customer-price-history.service.ts": "keyed by product",
  "estimates/estimates.service.ts": "matches lines for a conversion",
  "invoices/invoice-follow-order.ts":
    "re-ranks stored positions after an order reorder; shows no list",
  "invoices/correction/restore-sale.ts":
    "W-3626: line ids and products, to match a reason to its line; shows no list",
  "invoices/invoice-display-unit.ts": "maps the array it receives, in order",
  "invoices/invoice-edit-policy.ts":
    "reads line ids and unit labels to judge an edit; shows no list",
  "invoices/invoice-payments.ts":
    "W-3647: reads line discounts to judge a payment against the total; shows no list",
  "invoices/order-edit-revert-set.ts":
    "W-3647: reads line discounts to tell why an invoice is paid; shows no list",
  "invoices/invoice-line-relink.ts":
    "reads line links, prices and quantities to pair exact lines and write links only (B1659 PR-B); shows no list",
  "invoices/invoice-order-match.ts":
    "reads line links and quantities to judge whether a write reaches them (B1659); shows no list",
  "invoices/invoice-pdf-template.tsx": "renders the array the PDF service hands it",
  "invoices/invoices.service.ts":
    "writers and guards; findOne (now invoice-find-one.ts) is pinned below",
  "invoices/correction/follow-invoice-lines.ts":
    "W-4004: matches lines to the order's by id to name those whose discount ends; shows no list",
  "invoices/invoice-customer-move.ts":
    "W-1850: reads the invoice lines to re-total and to re-stamp MSRP for the new customer; shows no list",
  "invoices/moved-prices.ts":
    "W-3621: prices by line id, beside the lines findOne returns in order; shows no list",
  "invoices/nightly-checks.ts": "compares billed amounts with the order (W-3300); shows no list",
  "invoices/nsf-line.ts": "a comment names the read",
  "invoices/order-backsync-aggregate.ts": "sums",
  "invoices/partial-price-follow.ts": "reprices by line id",
  "invoices/price-adjustment-label.ts":
    "the products of the lines being adjusted, to name the price (W-3195); shows no list",
  "invoices/price-adjustment-ledger.ts": "ledger lines by id",
  "invoices/resync-plan.ts":
    "reads line links and quantities to vouch for a hand-added fee line a restate keeps (B1659 PR-K); shows no list",
  "invoices/return-undo-ledger.ts":
    "W-3907: the lines an undone return was booked on, by id (moved out of price-adjustment-ledger.ts); shows no list",
  "invoices/split-draft-reconcile.ts":
    "reads line links, category, pack, quantities and ids to pair drafts and spot a stale one (W-2667); shows no list",
  "invoices/split-invoice-retry.ts": "a comment names the read",
  "invoices/update-from-order.ts":
    "pairs invoice lines to order lines by id and re-ranks them through stampFromOrder; shows no list",
  "orders/delivered-line-projection.ts":
    "reads invoice line ids to find a credit standing on the order; shows no list (W-1726)",
  "orders/edit-overpay-judge.ts": "matches lines by id for the credit floor (B1595)",
  "orders/open-order-lines.ts": "sums",
  "returns/inline-returns-pricing.ts": "caps a return credit at the last paid price (W-1316)",
  "returns/inline-returns-quote.service.ts": "matches lines for a return",
  "returns/never-billed-gap.ts": "sums the billed split per line for the never-billed gap",
  "returns/returns-returnable.ts": "sums charged pieces per product (B1531b)",
  "returns/returns.service.ts": "headroom",
  "returns/standard-refund-pricing.ts": "prices a return",
  "sales-agents/commission-engine.service.ts": "commission sums",
  "sales-facts/sales-facts.service.ts": "facts, sorted by its own byLineDesc",
};

const stripComments = (s: string) => s.replace(/\/\*[\s\S]*?\*\/|(^|[^:])\/\/[^\n]*/g, "$1");

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === "testing" ? [] : sourceFiles(full);
    return /\.tsx?$/.test(e.name) && !/\.spec\.tsx?$/.test(e.name) ? [full] : [];
  });
}

const relative = (full: string) => path.relative(SRC, full).split(path.sep).join("/");
const read = (rel: string) => fs.readFileSync(path.join(SRC, rel), "utf8");
const calls = (src: string) => (stripComments(src).match(/\binvoiceLinesInOrder\(/g) ?? []).length;

describe("invoice line order inventory (SA-1058)", () => {
  const readers = sourceFiles(SRC)
    .filter((f) => READS_LINES.test(fs.readFileSync(f, "utf8")))
    .map(relative)
    .sort();

  it("every file that reads an invoice's lines is placed: a shown copy or a stated reason", () => {
    expect(readers).toEqual([...Object.keys(SHOWN), ...Object.keys(NOT_SHOWN)].sort());
  });

  it.each(Object.entries(SHOWN))("%s calls the helper %i time(s)", (file, count) => {
    expect(calls(read(file))).toBe(count);
  });

  it("findOne, the screen and the buyer's copy, returns the helper's order", () => {
    const src = stripComments(read("invoices/invoice-find-one.ts"));
    const start = src.indexOf("export async function findInvoiceOne(");
    expect(start).toBeGreaterThan(-1);
    const body = src.slice(start);
    expect(calls(body)).toBe(1);
  });

  it("P4: the A-Z comparator is called only by the shown-order helper (W-1187), never by a reader directly", () => {
    const callers = sourceFiles(SRC)
      .map(relative)
      .filter((f) => f !== "invoices/invoice-line-order.ts")
      .filter((f) => /\bsortInvoiceLines\(/.test(stripComments(read(f))));
    expect(callers).toEqual(["invoices/invoice-line-position.ts"]);
  });

  it("nothing sorts an invoice's own items array: the send fingerprint hashes it in array order", () => {
    const offenders = sourceFiles(SRC)
      .filter((f) =>
        /\b(?:inv|invoice|snapshot|model)\??\.items\??\.(?:sort|reverse)\(/.test(
          fs.readFileSync(f, "utf8"),
        ),
      )
      .map(relative);
    expect(offenders).toEqual([]);
  });
});
