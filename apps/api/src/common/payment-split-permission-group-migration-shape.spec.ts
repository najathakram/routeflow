import { readFileSync, readdirSync } from "fs";
import { join } from "path";
import { OperatorPermissionGroup } from "@prisma/client";

/**
 * W-1469 H-4a (lead ruling 11-30 09:23Z), DB Sitting 2: the folder adds PAYMENT_SPLIT to "OperatorPermissionGroup" and nothing else.
 * Pins the SQL text, so a later edit cannot slip a use of the value (unsafe in the adding transaction) or a stamp into it.
 */
const FOLDER = "20261204000300_payment_split_permission_group";
const MIGRATIONS_DIR = join(__dirname, "..", "..", "prisma", "migrations");
const sql = readFileSync(join(MIGRATIONS_DIR, FOLDER, "migration.sql"), "utf8");
const executable = sql
  .split("\n")
  .filter((line) => !line.trim().startsWith("--"))
  .join("\n");
const statements = executable
  .split(";")
  .map((s) => s.replace(/\s+/g, " ").trim())
  .filter(Boolean);

describe("W-1469 H-4a PAYMENT_SPLIT migration folder", () => {
  it("sorts after master newest and #5109 (20261204000200) and owns its timestamp", () => {
    const all = readdirSync(MIGRATIONS_DIR).filter((n) => n !== "migration_lock.toml");
    expect(FOLDER > "20261201000100_staff_roles_surface_layouts").toBe(true);
    expect(FOLDER > "20261204000200").toBe(true);
    expect(all.filter((n) => n.startsWith("20261204000300"))).toEqual([FOLDER]);
  });

  it("is exactly one bounded transaction holding the one ADD VALUE", () => {
    expect(statements).toEqual([
      "BEGIN",
      "SET LOCAL lock_timeout = '5s'",
      `ALTER TYPE "OperatorPermissionGroup" ADD VALUE 'PAYMENT_SPLIT'`,
      "COMMIT",
    ]);
  });

  it("the generated enum has PAYMENT_SPLIT right after COUNTER (W-2915 appends ISSUED_EDIT)", () => {
    expect(Object.values(OperatorPermissionGroup).slice(-3)).toEqual([
      "COUNTER",
      "PAYMENT_SPLIT",
      "ISSUED_EDIT",
    ]);
  });
});
