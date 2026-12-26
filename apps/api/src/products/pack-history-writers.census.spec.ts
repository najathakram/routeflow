import { readdirSync, readFileSync, statSync } from "fs";
import { join, relative } from "path";
import { callBlocks, dataArgKind } from "./tripwire-scan";
import { stripComments } from "./variant-name-census-scan";

/**
 * W-3008: an order line's size is read from its product's pack history, so a pack change that leaves no row, or a row that is
 * later removed, silently puts the wrong goods back on the shelf. Every write to an existing product that names `unitsPerBox`,
 * or whose data the scan cannot see into, sits on one of the two lists below.
 */
const API = join(__dirname, "..", "..");
const REPO = join(API, "..", "..");

function walk(dir: string, out: string[] = []): string[] {
  for (const n of readdirSync(dir)) {
    const f = join(dir, n);
    if (n === "node_modules" || n === "testing" || n === "fixtures") continue;
    if (statSync(f).isDirectory()) walk(f, out);
    else if (/\.[cm]?[jt]s$/.test(n) && !/\.(spec|test|d)\.[cm]?[jt]s$/.test(n)) out.push(f);
  }
  return out;
}
const read = (root: string, dir: string) =>
  walk(join(root, dir)).map((f) => ({
    file: relative(root, f).replace(/\\/g, "/"),
    text: stripComments(readFileSync(f, "utf8")),
  }));
const SRC = read(API, "src");
const ALL = [...SRC, ...read(API, "scripts"), ...read(REPO, "scripts")];

/** Writes that can change a pack: each file records the change before it, through the one helper. */
const RECORDS: Record<string, number> = {
  "src/import/variant-resolution.service.ts": 1,
  "src/products/product-families.service.ts": 1,
  "src/products/products.service.ts": 1,
};
/** Writes the scan cannot see into, that never name a pack. */
const NEVER_A_PACK: Record<string, number> = {
  "src/products/family-price.ts": 1, // prices
  "src/products/product-code-release.ts": 2, // sku, barcode
};

/**
 * What each caller of the reader reads today's pack with. It must come first: a pack change between the two reads then still
 * finds its row and the line keeps its size; the other way round the line takes the new pack.
 */
const TODAYS_PACK: Record<string, string[]> = {
  "src/buyer/buyer.controller.ts": ["const upbByProduct = new Map("],
  "src/invoices/order-backsync.ts": [], // compares with the pack on the invoice line, not with today's
  "src/orders/delivered-line-correction.ts": ["loadLiveUnitsPerBoxByProduct(tx"],
  "src/orders/edit-overpay-judge.ts": ["product: { select: { unitsPerBox: true } }"],
  "src/orders/edited-line-qty.ts": ["await packForLineEdit("],
  "src/orders/live-pack-map.ts": ["await loadLiveUnitsPerBoxByProduct("],
  "src/orders/order-find-one.ts": ["const livePacks = new Map("],
  "src/orders/order-merge-fold.ts": ["upbByProduct.set(", "upbByProduct.set("],
  // the sale reads both under the product lock a pack change also takes, so there the lock comes first
  "src/orders/order-stock.ts": ["await lockProductsForStock(tx", "db.product.findMany("],
  "src/orders/settle-split-free-units.ts": ["await tx.product.findMany("],
  "src/orders/orders.controller.ts": ["ordersService.liveUnitsPerBoxByProduct("],
  "src/orders/stored-line-merge.ts": ["product.unitsPerBox"],
  "src/products/billed-at-sold-size.ts": [], // the size it replaces is the pack stored on the invoice row, not today's
  "src/products/sold-pack.ts": [], // its callers read today's pack first, as its header asks
  "src/returns/inline-returns-quote.service.ts": ["db.product.findMany("],
  // the first call sizes lines whose packs its caller read and hands in
  "src/returns/returns-restock-pieces.ts": [
    "packs: Awaited<ReturnType<typeof resolvePackFactors>>",
    "resolvePackFactors({",
  ],
};
const readerCalls = (text: string) =>
  [...text.matchAll(/await (?:markOwnPack|ownPacksOf|historyOfPlain)\(/g)].map((m) => m.index);
const packReadFirst = (text: string, reads: string[]) =>
  readerCalls(text).every((call, i, calls) =>
    reads[i] ? text.slice(calls[i - 1] ?? 0, call).includes(reads[i]) : reads.length === 0,
  );

/**
 * An order line's date says what a PLAIN number on it counts. So every write that puts a number on a stored line, or gives a
 * new line an older date, is listed with the size that number is in. A new one is red here until it has its answer.
 * Not here, as they write no quantity: `deliveredQty` (routes.service.ts, delivered-line-correction.ts, delivered-stamp.ts),
 * `invoicedQty`, status, position, notes. A template's order is new: today's pack, today's date.
 */
const NUMBER_ON_A_STORED_LINE: Record<string, string[]> = {
  "src/invoices/finalize-order-recompute.ts": ["struck off: 0"],
  "src/invoices/order-backsync.ts": [
    "the line's own: a bill line in another size opens its own line (order-backsync-aggregate.ts)",
  ],
  "src/orders/line-rebuild-carry.ts": ["no number: the date itself"],
  "src/orders/order-line-removal.ts": [
    "a swap: today's, and it takes today's date",
    "struck off: 0",
  ],
  "src/orders/order-merge-fold.ts": [
    "one size per fold, with its oldest date (merge-line-writes.ts)",
    "the same, force-consolidate",
  ],
  "src/orders/orders.service.ts": [
    "no number: notes and reasons (fastData)",
    "a line edit: the line's own (packForLineEdit); a split stays a split",
    "at the door, removed: 0",
    "at the door, changed: the line's own",
    "at the door, added: only onto a line of today's pack (stored-line-merge.ts)",
  ],
};
const OLDER_DATE_ON_A_NEW_LINE: Record<string, string[]> = {
  "src/orders/order-merge-fold.ts": ["one size per fold, with its oldest date", "the same"],
  "src/orders/orders.service.ts": [
    "customer and driver list (carry-line-category.ts): the line's own, or dated again (line-rebuild-carry.ts)",
    "office list (replace-all-line-build.ts): the same",
  ],
  "src/orders/unit-line-edit.ts": ["a unit line, never plain: its unit says the size"],
};
const perFile = (methods: string[], hit: (block: string) => boolean) =>
  Object.fromEntries(
    SRC.map((f) => [f.file, callBlocks(f.text, "orderItem", methods).filter(hit).length]).filter(
      ([, n]) => n,
    ),
  );
const counts = (list: Record<string, string[]>) =>
  Object.fromEntries(Object.entries(list).map(([file, sizes]) => [file, sizes.length]));

const EDITS = ["update", "updateMany", "updateManyAndReturn", "upsert"];
const packWrites = (text: string) =>
  callBlocks(text, "product", EDITS).filter(
    (b) => /unitsPerBox/.test(b) || dataArgKind(b) !== "literal",
  ).length;

describe("W-3008 census: the pack history", () => {
  it("every write that can change an existing product's pack is listed", () => {
    const found = SRC.map((f) => [f.file, packWrites(f.text)] as const).filter(([, n]) => n > 0);
    expect(Object.fromEntries(found)).toEqual({ ...RECORDS, ...NEVER_A_PACK });
  });

  it.each(Object.keys(RECORDS))("%s records the change", (file) => {
    expect(SRC.find((f) => f.file === file)!.text).toMatch(/\brecordPackChange\(\s*tx\b/);
  });

  it("the files that never write a pack don't name one in a write", () => {
    for (const file of Object.keys(NEVER_A_PACK)) {
      const { text } = SRC.find((f) => f.file === file)!;
      expect(callBlocks(text, "product", EDITS).join()).not.toMatch(/unitsPerBox/);
      expect(text).not.toMatch(/\bdata\.unitsPerBox\s*=/);
    }
  });

  it("a raw SQL pack write records it too: the one script", () => {
    const raw = ALL.filter((f) => /UPDATE\s+"Product"[^;`]*"unitsPerBox"\s*=/.test(f.text));
    expect(raw.map((f) => f.file)).toEqual(["scripts/propose-pack-sizes.mjs"]);
    expect(raw[0].text).toMatch(/INSERT INTO "AuditLog"[\s\S]*product\.pack_changed/);
    // and waits for a sale that is still being saved, as recordPackChange does
    expect(raw[0].text).toMatch(
      /FROM "Product"[^`]*FOR UPDATE`[\s\S]*UPDATE "Product" SET "unitsPerBox"/,
    );
  });

  it("nothing deletes or rewrites audit rows, so no pack row can go", () => {
    const touches = ALL.filter(
      (f) =>
        callBlocks(f.text, "auditLog", ["delete", "deleteMany", ...EDITS]).length > 0 ||
        /(DELETE\s+FROM|UPDATE|TRUNCATE(\s+TABLE)?)\s+"?AuditLog/i.test(f.text),
    );
    // The pickup email claim updates its own order row, matched by that row's id.
    expect(touches.map((f) => f.file)).toEqual([
      "src/orders/counter-sale/pickup-complete-claim.ts",
    ]);
  });

  it("every caller of the reader is listed, and reads today's pack before the history", () => {
    const callers = SRC.filter(
      (f) => f.file !== "src/products/pack-history.ts" && readerCalls(f.text).length > 0,
    );
    expect(callers.map((f) => f.file).sort()).toEqual(Object.keys(TODAYS_PACK).sort());
    const wrong = callers.filter((f) => !packReadFirst(f.text, TODAYS_PACK[f.file]));
    expect(wrong.map((f) => f.file)).toEqual([]);
  });

  it("every write that puts a number on a stored order line says which size it is in", () => {
    const found = perFile(
      EDITS,
      (b) => /\b(qty|boxes)\s*:/.test(b) || !["literal", "none"].includes(dataArgKind(b)),
    );
    expect(found).toEqual(counts(NUMBER_ON_A_STORED_LINE));
  });

  it("so does every new order line that takes an older line's date", () => {
    const found = perFile(["create", "createMany"], (b) =>
      /createdAt|carriedLine|\.\.\.built/.test(b),
    );
    expect(found).toEqual(counts(OLDER_DATE_ON_A_NEW_LINE));
  });

  it("probe: the history first is red", () => {
    const [live, history] = ["await tx.product.findMany(x); ", "await ownPacksOf(tx, lines); "];
    expect(packReadFirst(live + history, ["tx.product.findMany("])).toBe(true);
    expect(packReadFirst(history + live, ["tx.product.findMany("])).toBe(false);
  });
});
