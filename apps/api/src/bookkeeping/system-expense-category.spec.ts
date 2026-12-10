/**
 * W-1894: a system ExpenseCategory (code + name) is resolved by code, then by exact name, then
 * created with one non-aborting INSERT ... ON CONFLICT DO NOTHING. A business's own category with
 * the system name (under another code) is reused, never a unique-name collision.
 */
import { readdirSync, readFileSync } from "fs";
import { join, relative } from "path";
import { resolveSystemExpenseCategoryInTx } from "./system-expense-category";

const SYSTEM = { code: "COMMISSIONS_AND_FEES", name: "Commissions and Fees" };

function makeTx() {
  return {
    expenseCategory: {
      findFirst: jest.fn(),
      createMany: jest.fn().mockResolvedValue({ count: 1 }),
      create: jest.fn(),
    },
  };
}

describe("resolveSystemExpenseCategoryInTx — by code, then by name, then create (W-1894)", () => {
  it("returns the row with the system code", async () => {
    const tx = makeTx();
    tx.expenseCategory.findFirst.mockResolvedValueOnce({ id: "by-code" });
    await expect(resolveSystemExpenseCategoryInTx(tx as any, SYSTEM)).resolves.toEqual({
      id: "by-code",
    });
    expect(tx.expenseCategory.findFirst).toHaveBeenCalledWith({ where: { code: SYSTEM.code } });
    expect(tx.expenseCategory.createMany).not.toHaveBeenCalled();
  });

  it("else returns the business's own category with the exact same name, creating nothing", async () => {
    const tx = makeTx();
    tx.expenseCategory.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: "custom", code: "CUSTOM_CF" });
    await expect(resolveSystemExpenseCategoryInTx(tx as any, SYSTEM)).resolves.toEqual({
      id: "custom",
      code: "CUSTOM_CF",
    });
    expect(tx.expenseCategory.findFirst).toHaveBeenNthCalledWith(2, {
      where: { name: SYSTEM.name },
    });
    expect(tx.expenseCategory.createMany).not.toHaveBeenCalled();
    expect(tx.expenseCategory.create).not.toHaveBeenCalled();
  });

  it("else creates it with createMany skipDuplicates and returns the re-read row", async () => {
    const tx = makeTx();
    tx.expenseCategory.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: "created" });
    await expect(resolveSystemExpenseCategoryInTx(tx as any, SYSTEM)).resolves.toEqual({
      id: "created",
    });
    expect(tx.expenseCategory.createMany).toHaveBeenCalledWith({
      data: [{ name: SYSTEM.name, code: SYSTEM.code, isCustom: false }],
      skipDuplicates: true,
    });
    expect(tx.expenseCategory.create).not.toHaveBeenCalled();
  });

  it("returns null when nothing can be read after the insert", async () => {
    const tx = makeTx();
    tx.expenseCategory.findFirst.mockResolvedValue(null);
    await expect(resolveSystemExpenseCategoryInTx(tx as any, SYSTEM)).resolves.toBeNull();
  });
});

describe("no runtime file creates an ExpenseCategory outside the shared resolver (W-1894)", () => {
  const SRC = join(__dirname, "..");
  // Setup seeds and the import creators are the only other writers (W-1894 decision scope).
  const ALLOWED = new Set([
    "bookkeeping/system-expense-category.ts",
    // createExpenseCategory (the custom create) and ensureSystemCategories (the seed) only; the
    // ensureInventoryPurchaseCategory body is pinned separately below.
    "bookkeeping/bookkeeping.service.ts",
    "tenants/tenants.service.ts",
    "platform-admin/platform-admin.service.ts",
    "import/import.service.ts",
  ]);
  const WRITE = /expenseCategory\s*\.\s*(create|createMany|createManyAndReturn|upsert)\s*\(/;

  function walk(dir: string, out: string[]) {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p, out);
      else if (e.name.endsWith(".ts") && !/\.(spec|test)\.ts$/.test(e.name)) out.push(p);
    }
  }

  it("only the helper, the setup seeds and the import write expenseCategory rows", () => {
    const files: string[] = [];
    walk(SRC, files);
    const offenders = files
      .map((f) => relative(SRC, f).split("\\").join("/"))
      .filter((rel) => WRITE.test(readFileSync(join(SRC, rel), "utf8")) && !ALLOWED.has(rel));
    expect({ offenders }).toEqual({ offenders: [] });
  });

  it("commission-statements.service.ts has no expenseCategory write", () => {
    const src = readFileSync(join(SRC, "sales-agents/commission-statements.service.ts"), "utf8");
    expect(WRITE.test(src)).toBe(false);
  });

  it("ensureInventoryPurchaseCategory has no expenseCategory write", () => {
    const src = readFileSync(join(SRC, "bookkeeping/bookkeeping.service.ts"), "utf8");
    const start = src.indexOf("async ensureInventoryPurchaseCategory");
    expect(start).toBeGreaterThan(-1);
    const body = src.slice(start, src.indexOf("\n  }\n", start));
    expect(WRITE.test(body)).toBe(false);
    expect(body).toContain("resolveSystemExpenseCategoryInTx");
  });
});
