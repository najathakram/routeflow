import { readFileSync, readdirSync } from "fs";
import { join } from "path";
import { PaymentRecordedVia } from "@prisma/client";

/**
 * W-1469 H-4 (SA-1549 (b)), DB Sitting 2: one new enum "PaymentRecordedVia" and six nullable columns in one additive
 * folder. No default, no back-fill, no index, no CHECK, and no second void-date column ("voidedAt" exists since
 * 20261122000100_void_date). Pins the SQL text.
 */
const FOLDER = "20261206000200_payment_recorder_void_columns";
const MIGRATIONS_DIR = join(__dirname, "..", "..", "prisma", "migrations");
const sql = readFileSync(join(MIGRATIONS_DIR, FOLDER, "migration.sql"), "utf8");
const executable = sql
  .split("\n")
  .filter((line) => !line.trim().startsWith("--"))
  .join("\n");
const squash = (s: string) => s.replace(/\s+/g, " ").trim();

describe("W-1469 H-4 payment recorder and void columns migration folder", () => {
  it("sorts after the newest earlier migration and owns its timestamp", () => {
    const all = readdirSync(MIGRATIONS_DIR).filter((n) => n !== "migration_lock.toml");
    expect(FOLDER > "20261129000400_invoice_line_grouping").toBe(true);
    expect(all.filter((n) => n.startsWith("20261206000200"))).toEqual([FOLDER]);
  });

  it("is one bounded transaction", () => {
    expect((executable.match(/^BEGIN;/gm) ?? []).length).toBe(1);
    expect((executable.match(/^COMMIT;/gm) ?? []).length).toBe(1);
    expect(executable).toContain("SET LOCAL lock_timeout = '5s'");
  });

  it("creates the PaymentRecordedVia type with exactly the six surfaces", () => {
    expect(squash(executable)).toContain(
      `CREATE TYPE "PaymentRecordedVia" AS ENUM ('STAFF', 'DRIVER', 'COUNTER', 'BUYER_ONLINE', 'IMPORT', 'SYSTEM');`,
    );
    expect(Object.values(PaymentRecordedVia)).toEqual([
      "STAFF",
      "DRIVER",
      "COUNTER",
      "BUYER_ONLINE",
      "IMPORT",
      "SYSTEM",
    ]);
  });

  it("adds exactly the six nullable columns, no default, and no second voidedAt", () => {
    const added = [...executable.matchAll(/ADD COLUMN\s+"(\w+)"\s+("?\w+"?)/g)].map(
      (m) => `${m[1]} ${m[2]}`,
    );
    expect(added).toEqual([
      "recordedById TEXT",
      `recordedVia "PaymentRecordedVia"`,
      "voidedById TEXT",
      "voidReason TEXT",
      "recordedById TEXT",
      `recordedVia "PaymentRecordedVia"`,
    ]);
    const flat = squash(executable);
    expect(flat).toContain(`ALTER TABLE "InvoicePayment" ADD COLUMN "recordedById" TEXT,`);
    expect(flat).toContain(`ALTER TABLE "AdvancePayment" ADD COLUMN "recordedById" TEXT,`);
    expect((executable.match(/ALTER TABLE/g) ?? []).length).toBe(2);
    expect(executable).not.toMatch(/\bNOT NULL\b|\bDEFAULT\b|voidedAt/i);
  });

  it("is additive: nothing dropped, rewritten, backfilled, constrained or indexed", () => {
    expect(executable).not.toMatch(
      /\bDROP\b|\bTRUNCATE\b|^\s*(UPDATE|DELETE|INSERT)\b|ALTER COLUMN|\bRENAME\b|\bCREATE (UNIQUE )?INDEX\b|\bCREATE TABLE\b|\bCONSTRAINT\b|\bREFERENCES\b|ADD VALUE/im,
    );
  });
});
