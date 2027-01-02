import * as fs from "fs";
import * as path from "path";

/**
 * W-3345, guard 1 of the stock decision (2026-12-28). Goods move through one door: `applyStockMovements` writes the stock row
 * and the counter, and order-stock.ts decides for an order. Below is every place that writes a stock row or calls one of the
 * two today, with its count. The lists may only shrink: a new caller is red until it goes through the function that is there.
 *
 * `Product.currentStock` has its own guard, stock-writers-coverage.spec.ts. Scripts outside `src` aren't read here.
 */
const SRC = path.resolve(__dirname, "..");

/** A row written past `applyStockMovements`: none of them moves a piece. */
const ROW_WRITES: Record<string, number> = {
  "inventory/stock-movements.ts": 1, // the door itself
  "inventory/b562-repair/d2-repair.ts": 1, // COST_BASIS, quantity 0
  "inventory/unit-repair/unit-repair.ts": 1, // COST_BASIS, quantity 0
  "inventory/inventory.service.ts": 1, // COST_BASIS, quantity 0
  "suppliers/suppliers.service.ts": 1, // takes a deleted supplier's name off its rows
};

const DOOR_CALLS: Record<string, number> = {
  "import/inventory-import.ts": 1,
  "inventory/inventory.service.ts": 8,
  "inventory/landed-cost-posting.ts": 1,
  "orders/order-stock.ts": 2,
  "products/pack-intro-apply.ts": 2,
  "products/products.service.ts": 1,
  "returns/inline-returns.service.ts": 1,
  "returns/returns-restock.util.ts": 1,
  "returns/returns.service.ts": 1,
  "vendor-bills/vendor-bills.service.ts": 2,
};

const ORDER_CALLS: Record<string, number> = {
  "customers/customer-delete-stock.ts": 1,
  "invoices/backsync-stock-settle.ts": 1,
  "order-templates/order-templates.service.ts": 1,
  "orders/order-cancel-tx.ts": 1,
  "orders/order-stock.ts": 1, // the reopen
  "orders/orders.service.ts": 10, // create, promote, demote, reopen, edit, at the door, delete, and three pass-throughs
};

const ROW_WRITE =
  /\bstockMovement\s*\.(?:create|update|upsert|delete)\w*\s*\(|(?:INSERT INTO|UPDATE|DELETE FROM)\s+"StockMovement"/g;
const DOOR_CALL = /(?<!function\s+)\bapplyStockMovements\s*\(/g;
const ORDER_CALL =
  /(?<!function\s+|private\s+)\b(?:decrementStockForSale|settleStockForEdit|restoreStockForReopen)\s*\(/g;

const stripComments = (src: string) =>
  src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
const count = (src: string, re: RegExp) => (stripComments(src).match(re) ?? []).length;

function sources(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === "testing" ? [] : sources(full);
    return e.name.endsWith(".ts") && !e.name.endsWith(".spec.ts") ? [full] : [];
  });
}

describe("one door for stock", () => {
  const files = sources(SRC).map((f) => ({
    rel: path.relative(SRC, f).split(path.sep).join("/"),
    src: fs.readFileSync(f, "utf8"),
  }));
  const found = (re: RegExp) =>
    Object.fromEntries(files.map((f) => [f.rel, count(f.src, re)]).filter(([, n]) => n));

  it("no stock write outside the door", () => {
    expect(found(ROW_WRITE)).toEqual(ROW_WRITES);
    expect(found(DOOR_CALL)).toEqual(DOOR_CALLS);
    expect(found(ORDER_CALL)).toEqual(ORDER_CALLS);
  });

  it("sees a planted write of each kind, and no comment or declaration", () => {
    expect(count("await tx.stockMovement\n  .createMany({ data });", ROW_WRITE)).toBe(1);
    expect(count('await tx.$executeRaw`INSERT INTO "StockMovement" (id)`;', ROW_WRITE)).toBe(1);
    expect(count("await applyStockMovements(tx, tenantId, rows);", DOOR_CALL)).toBe(1);
    expect(count("await deps.settleStockForEdit(tx, order, held, []);", ORDER_CALL)).toBe(1);
    expect(count("export async function applyStockMovements(", DOOR_CALL)).toBe(0);
    expect(count("  // applyStockMovements(tx)\n/* applyStockMovements(tx) */", DOOR_CALL)).toBe(0);
  });
});
