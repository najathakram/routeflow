import { readFileSync, readdirSync } from "fs";
import { join } from "path";

/**
 * W-1485 / SA-1308 PR-1 (T12): `Invoice.lineGrouping` and `InvoiceItem.productCategoryLabel` as one additive migration.
 * Exactly two ADD COLUMN statements, both TEXT, both nullable, no default, no backfill, no constraint. The generated Prisma
 * client selects both columns on every invoice read, so the deploy order is the usual L-184 one (migrate prod, drift exit 0,
 * then merge); the header says so.
 */
const FOLDER = "20261129000400_invoice_line_grouping";
const MIGRATIONS_DIR = join(__dirname, "..", "..", "prisma", "migrations");
const SCHEMA_DIR = join(__dirname, "..", "..", "prisma", "schema");

const sql = readFileSync(join(MIGRATIONS_DIR, FOLDER, "migration.sql"), "utf8");
const executable = sql
  .split("\n")
  .filter((line) => !line.trim().startsWith("--"))
  .join("\n");
const squash = (s: string) => s.replace(/\s+/g, " ").trim();

describe("W-1485 PR-1 migration folder", () => {
  it("sorts after the previous newest migrations and owns its timestamp", () => {
    const all = readdirSync(MIGRATIONS_DIR).filter((n) => n !== "migration_lock.toml");
    expect(FOLDER > "20261129000300").toBe(true);
    expect(FOLDER > "20261126000200_invoice_item_system_kind_imported_summary").toBe(true);
    expect(all.filter((n) => n.startsWith("20261129000400"))).toEqual([FOLDER]);
  });

  it("is one bounded transaction", () => {
    expect((executable.match(/^BEGIN;/gm) ?? []).length).toBe(1);
    expect((executable.match(/^COMMIT;/gm) ?? []).length).toBe(1);
    expect(executable).toContain("SET LOCAL lock_timeout = '5s'");
  });

  it("is exactly two ADD COLUMN statements, and nothing else", () => {
    const statements = squash(executable)
      .split(";")
      .map((s) => s.trim())
      .filter(Boolean)
      .filter((s) => s !== "BEGIN" && s !== "COMMIT" && !s.startsWith("SET LOCAL lock_timeout"));
    expect(statements).toEqual([
      `ALTER TABLE "Invoice" ADD COLUMN "lineGrouping" TEXT`,
      `ALTER TABLE "InvoiceItem" ADD COLUMN "productCategoryLabel" TEXT`,
    ]);
    expect((executable.match(/ADD COLUMN/g) ?? []).length).toBe(2);
  });

  it("is additive: nullable, no default, no backfill, no constraint, no index, nothing dropped", () => {
    expect(executable).not.toMatch(/\bNOT NULL\b/i);
    expect(executable).not.toMatch(
      /\bDROP\b|\bTRUNCATE\b|^\s*(UPDATE|DELETE|INSERT)\b|ALTER COLUMN|\bRENAME\b|\bDEFAULT\b|\bCHECK\b|ADD CONSTRAINT|CREATE (UNIQUE )?INDEX/im,
    );
  });

  it("states the lock profile, the deploy order and the rollback in its header", () => {
    expect(sql).toMatch(/LOCK PROFILE/);
    expect(sql).toMatch(/DEPLOY ORDER \(L-184\)/);
    expect(sql).toMatch(/Rollback/);
  });

  it("matches the schema: both columns are optional Strings in finance.prisma", () => {
    const finance = readFileSync(join(SCHEMA_DIR, "finance.prisma"), "utf8");
    const model = (name: string) =>
      finance.match(new RegExp(`model ${name} \\{[\\s\\S]*?\\n\\}`))![0];
    expect(model("Invoice")).toMatch(/^\s*lineGrouping\s+String\?\s*(\/\/.*)?$/m);
    expect(model("InvoiceItem")).toMatch(/^\s*productCategoryLabel\s+String\?\s*(\/\/.*)?$/m);
    expect(model("Invoice")).not.toMatch(/lineGrouping[^\n]*@default/);
    expect(model("InvoiceItem")).not.toMatch(/productCategoryLabel[^\n]*@default/);
  });
});
