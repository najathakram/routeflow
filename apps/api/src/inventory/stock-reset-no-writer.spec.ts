import { readFileSync } from "node:fs";
import path from "node:path";

/**
 * Row 562 S2b (decision 2026-12-10, G4 / R6(f)): the reset's own files never write stock. The one stock writer is
 * `applyStockMovements`, reached only through the count engine's commit (`commitResetSession`). A reset file that wrote
 * `currentStock` or a StockMovement itself would skip the product locks, the one-movement-per-product rule and the resume.
 */
const FILES = [
  "stock-reset-apply.ts",
  "stock-reset-marker.ts",
  "stock-reset-reads.ts",
  "stock-reset.service.ts",
  "stock-reset-scope.ts",
  "stock-reset-resolver.ts",
  "stock-reset.controller.ts",
];

const STOCK_WRITE =
  /\bstockMovement\s*\.\s*(create|createMany|update|updateMany|upsert|delete|deleteMany)\b|\bstockLot\s*\.\s*(create|createMany|update|updateMany|upsert|delete|deleteMany)\b|\bcurrentStock\s*:(?!\s*true\b)|\bapplyStockMovements\b|\$executeRaw|\$queryRaw/;

const code = (rel: string) =>
  readFileSync(path.resolve(__dirname, rel), "utf8")
    .split("\n")
    .filter((l) => !/^\s*(\*|\/\/|\/\*)/.test(l))
    .join("\n");

describe("Row 562 S2b - no reset file writes stock (G4)", () => {
  it.each(FILES)("%s writes no currentStock, StockMovement or StockLot", (rel) => {
    expect(code(rel).match(STOCK_WRITE)?.[0] ?? null).toBeNull();
  });

  it("the apply reaches stock only through the engine's commitResetSession", () => {
    expect(code("stock-reset-apply.ts")).toMatch(/inventory\.commitResetSession\(/);
  });

  it("detector self-test: writes are caught, reads are not", () => {
    expect(STOCK_WRITE.test("tx.stockMovement.create({ data })")).toBe(true);
    expect(STOCK_WRITE.test("data: { currentStock: 0 }")).toBe(true);
    expect(STOCK_WRITE.test("await applyStockMovements(tx, rows)")).toBe(true);
    expect(STOCK_WRITE.test("tx.$executeRaw`update`")).toBe(true);
    expect(STOCK_WRITE.test("select: { currentStock: true }")).toBe(false);
    expect(STOCK_WRITE.test("db.stockMovement.count({ where })")).toBe(false);
    expect(STOCK_WRITE.test("db.stockMovement.aggregate({ where })")).toBe(false);
  });
});
