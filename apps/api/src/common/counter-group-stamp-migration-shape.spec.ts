import { readFileSync, readdirSync } from "fs";
import { join } from "path";

/**
 * W-1496 T3a-2 (SA-1550 point 6, SA-1548 D2; counter = SA-930 Q3): folder 2 of 2 is the data stamp. Folder 1
 * (20261201000100_staff_roles_surface_layouts) added the COUNTER value; this is its first use, so it is a later transaction.
 * One idempotent UPDATE, no role filter, the column default untouched.
 */
const FOLDER = "20261206000300_counter_group_stamp";
const MIGRATIONS_DIR = join(__dirname, "..", "..", "prisma", "migrations");

const raw = () => readFileSync(join(MIGRATIONS_DIR, FOLDER, "migration.sql"), "utf8");
const header = () =>
  raw()
    .split("\n")
    .filter((l) => l.startsWith("--"))
    .join("\n");
const executable = () =>
  raw()
    .split("\n")
    .filter((line) => !line.trim().startsWith("--"))
    .join("\n");
const squash = (s: string) => s.replace(/\s+/g, " ").trim();
const statements = () =>
  executable()
    .split(";")
    .map((s) => squash(s))
    .filter((s) => s);

describe("W-1496 T3a-2 migration folder (COUNTER stamp)", () => {
  it("sorts after folder 1 and the other 2026-12-01 folders, and owns its timestamp alone", () => {
    const all = readdirSync(MIGRATIONS_DIR).filter((n) => n !== "migration_lock.toml");
    expect(all).toContain(FOLDER);
    expect(all).toContain("20261201000100_staff_roles_surface_layouts");
    // folder 1 (the enum add) must commit first; 000300/000400/000500 are reserved for other lanes and may not exist yet
    for (const before of [
      "20261201000100_staff_roles_surface_layouts",
      "20261201000300",
      "20261201000400",
      "20261201000500",
    ])
      expect(FOLDER > before).toBe(true);
    expect(all.filter((n) => n.startsWith("20261206000300"))).toEqual([FOLDER]);
  });

  it("is one bounded transaction holding exactly one UPDATE", () => {
    expect(statements()).toHaveLength(4);
    expect(statements()[0]).toBe("BEGIN");
    expect(statements()[1]).toBe("SET LOCAL lock_timeout = '5s'");
    expect(statements()[2]).toMatch(/^UPDATE "User" SET /);
    expect(statements()[3]).toBe("COMMIT");
  });

  it("appends COUNTER where ORDERS is denied, once, and bumps permissionsVersion", () => {
    const sql = statements()[2];
    expect(sql).toContain(
      `"deniedPermissionGroups" = array_append("deniedPermissionGroups", 'COUNTER'::"OperatorPermissionGroup")`,
    );
    expect(sql).toContain(`"permissionsVersion" = "permissionsVersion" + 1`);
    expect(sql).toContain(
      `WHERE 'ORDERS'::"OperatorPermissionGroup" = ANY("deniedPermissionGroups") AND NOT ('COUNTER'::"OperatorPermissionGroup" = ANY("deniedPermissionGroups"))`,
    );
  });

  it("has no role filter", () => {
    expect(executable()).not.toMatch(/"role"/);
  });

  it("changes no column default and runs no other DDL or DML", () => {
    expect(executable()).not.toMatch(
      /ALTER\s+(TABLE|COLUMN|TYPE)|SET DEFAULT|\bDROP\b|\bDELETE\b|\bINSERT\b|\bTRUNCATE\b/i,
    );
  });

  it("names the sitting order, the guards and the rollback in its header", () => {
    const h = header();
    expect(h).toContain("SA-1550");
    expect(h).toContain("20261201000100_staff_roles_surface_layouts");
    expect(h).toMatch(/LOCK PROFILE/);
    expect(h).toMatch(/DEPLOY ORDER/);
    for (const step of [
      /1\.\s+backup/,
      /2\.\s+prod-migrate folder 1/,
      /3\.\s+merge both PRs/,
      /4\.\s+wait until every deploy/,
      /5\.\s+apply this folder/,
      /6\.\s+drift check/,
    ]) {
      expect(h).toMatch(step);
    }
    expect(h).toMatch(/P2023/);
    expect(h).toMatch(/census count is zero/);
    expect(h).toMatch(/ORDERS denied and COUNTER not denied/);
    expect(h).toMatch(/Rollback\. REQUIRED before any Railway rollback/);
    expect(h).toContain(
      `array_remove("deniedPermissionGroups", 'COUNTER'::"OperatorPermissionGroup")`,
    );
    // one rollback path: the folder stays recorded, the strip runs again once the old deploy serves
    expect(h).toMatch(/STAYS recorded as applied/);
    expect(h).toMatch(/ONCE MORE when the old\s*\n?--\s*deploy reaches SUCCESS/);
    expect(h).not.toMatch(/nothing can write it/);
  });
});
