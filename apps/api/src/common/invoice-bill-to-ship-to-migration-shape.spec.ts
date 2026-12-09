import { readFileSync, readdirSync } from "fs";
import { join } from "path";

/**
 * W-1723 IF-2h PR 1: `Invoice.billTo` and `Invoice.shipTo`, two nullable Json columns, additive. Null reads as "no address
 * stamped" for every existing row, so no default, no backfill and no table rewrite. Pinned by shape: one transaction, a
 * bounded lock_timeout, one ALTER with the two ADD COLUMNs, nothing else.
 */
const FOLDER = "20261206000500_invoice_bill_to_ship_to";
const PREFIX = "20261206000500";
const MIGRATIONS_DIR = join(__dirname, "..", "..", "prisma", "migrations");
const MIGRATION = join(MIGRATIONS_DIR, FOLDER, "migration.sql");

function executableSql(): string {
  return readFileSync(MIGRATION, "utf8")
    .split("\n")
    .filter((line) => !line.trim().startsWith("--"))
    .join("\n");
}

describe("invoice billTo/shipTo migration shape (W-1723)", () => {
  it("sorts after every queued sitting folder and owns its timestamp", () => {
    for (const earlier of [
      "20261204000300_payment_split_permission_group",
      "20261206000100_collections_tables",
      "20261206000200_payment_recorder_void_columns",
      "20261206000300_counter_group_stamp",
      "20261206000400_customer_refund",
    ]) {
      expect(FOLDER > earlier).toBe(true);
    }
    expect(readdirSync(MIGRATIONS_DIR).filter((n) => n.startsWith(PREFIX))).toEqual([FOLDER]);
  });

  it("is exactly BEGIN; lock_timeout; one ALTER adding two nullable JSONB columns; COMMIT", () => {
    const sql = executableSql();
    const stmts = sql
      .split(";")
      .map((s) => s.replace(/\s+/g, " ").trim())
      .filter(Boolean);
    expect(stmts).toEqual([
      "BEGIN",
      "SET LOCAL lock_timeout = '5s'",
      `ALTER TABLE "Invoice" ADD COLUMN "billTo" JSONB, ADD COLUMN "shipTo" JSONB`,
      "COMMIT",
    ]);
    expect(sql).not.toMatch(/NOT NULL|DEFAULT|UPDATE|DROP|CREATE INDEX/i);
  });

  it("the Prisma Invoice model carries the same two nullable Json fields", () => {
    const schema = readFileSync(
      join(__dirname, "..", "..", "prisma", "schema", "finance.prisma"),
      "utf8",
    );
    const model = schema.slice(schema.indexOf("model Invoice {"));
    const body = model.slice(0, model.indexOf("\n}"));
    expect(body).toMatch(/^\s+billTo\s+Json\?\s*$/m);
    expect(body).toMatch(/^\s+shipTo\s+Json\?\s*$/m);
  });
});
