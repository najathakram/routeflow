import { readFileSync, readdirSync } from "fs";
import { join } from "path";
import { OPERATOR_PERMISSION_GROUP_VALUES } from "@routeflow/types";

/**
 * W-1496 T3a-1 (SA-1548 D2 + D4), T1: folder 1 is schema only. Two new tables (StaffRole, SurfaceLayout), four columns on
 * User, two enums, four CHECKs, one trigger on User and one new OperatorPermissionGroup value (COUNTER). No data step: the COUNTER stamp is folder 2
 * (20261206000300_counter_group_stamp, another PR; folder 1's applied header still names it 20261201000900, its first name), which runs after this deploy is serving (a value added in a transaction
 * cannot be used until it commits, and a client generated without it throws P2023).
 */
const FOLDER = "20261201000100_staff_roles_surface_layouts";
const MIGRATIONS_DIR = join(__dirname, "..", "..", "prisma", "migrations");

const raw = () => readFileSync(join(MIGRATIONS_DIR, FOLDER, "migration.sql"), "utf8");
const executable = () =>
  raw()
    .split("\n")
    .filter((line) => !line.trim().startsWith("--"))
    .join("\n");
const squash = (s: string) => s.replace(/\s+/g, " ").trim();
/** The one plpgsql body (its inner semicolons would split it); pinned by its own test below. */
const FUNCTION_BLOCK = /CREATE FUNCTION "user_staff_role_tenant_lock"\(\)[\s\S]*?\$\$;/g;

describe("W-1496 T3a-1 migration folder (staff roles, surface layouts, COUNTER)", () => {
  it("is the only folder of its timestamp and sorts after the previous newest folder", () => {
    const all = readdirSync(MIGRATIONS_DIR).filter((n) => n !== "migration_lock.toml");
    expect(FOLDER > "20261129000400_invoice_line_grouping").toBe(true);
    expect(all.filter((n) => n.startsWith("20261201000100"))).toEqual([FOLDER]);
  });

  it("is one bounded transaction", () => {
    expect((executable().match(/^BEGIN;/gm) ?? []).length).toBe(1);
    expect((executable().match(/^COMMIT;/gm) ?? []).length).toBe(1);
    expect(executable()).toContain("SET LOCAL lock_timeout = '5s'");
  });

  it("holds only CREATE TYPE/TABLE/INDEX/TRIGGER, ADD COLUMN, ADD CONSTRAINT, ALTER TYPE ADD VALUE and the one trigger function", () => {
    const fns = executable().match(FUNCTION_BLOCK) ?? [];
    expect(fns).toHaveLength(1);
    const stmts = executable()
      .replace(FUNCTION_BLOCK, "")
      .split(";")
      .map((s) => squash(s))
      .filter((s) => s && s !== "BEGIN" && s !== "COMMIT" && !s.startsWith("SET LOCAL"));
    expect(stmts.length).toBeGreaterThan(8);
    for (const st of stmts) {
      expect(st).toMatch(
        /^(CREATE TYPE|CREATE TABLE|CREATE UNIQUE INDEX|CREATE INDEX|CREATE TRIGGER "User_staffRole_tenant_lock" |ALTER TYPE "OperatorPermissionGroup" ADD VALUE|ALTER TABLE "[A-Za-z]+" (ADD COLUMN|ADD CONSTRAINT|VALIDATE CONSTRAINT))/,
      );
    }
    expect(executable()).not.toMatch(
      /\bDROP\b|\bTRUNCATE\b|^\s*(UPDATE|DELETE|INSERT)\b|ALTER COLUMN|\bRENAME\b|SET DEFAULT/im,
    );
  });

  it("adds COUNTER right after BAD_DEBT (H-4a appends PAYMENT_SPLIT after it) and does not use it", () => {
    expect(squash(executable())).toContain(
      `ALTER TYPE "OperatorPermissionGroup" ADD VALUE 'COUNTER'`,
    );
    expect(OPERATOR_PERMISSION_GROUP_VALUES.indexOf("COUNTER")).toBe(
      OPERATOR_PERMISSION_GROUP_VALUES.indexOf("BAD_DEBT") + 1,
    );
    expect(executable().match(/COUNTER/g)).toHaveLength(1);
  });

  it("carries the four CHECKs by name, each added NOT VALID and then validated", () => {
    const sql = squash(executable());
    const checks: Array<[string, string, string]> = [
      [
        "StaffRole",
        "StaffRole_capabilities_disjoint",
        `CHECK (NOT ("deniedCapabilities" && "grantedCapabilities"))`,
      ],
      [
        "User",
        "User_capabilities_disjoint",
        `CHECK (NOT ("deniedCapabilities" && "grantedCapabilities"))`,
      ],
      [
        "User",
        "User_staffRoleId_tenant_chk",
        `CHECK ("staffRoleId" IS NULL OR "tenantId" IS NOT NULL)`,
      ],
      [
        "SurfaceLayout",
        "SurfaceLayout_tenant_scope_chk",
        `CHECK ("scope" <> 'TENANT' OR "scopeId" = "tenantId")`,
      ],
    ];
    for (const [table, name, body] of checks) {
      expect(sql).toContain(`ALTER TABLE "${table}" ADD CONSTRAINT "${name}" ${body} NOT VALID`);
      expect(sql).toContain(`ALTER TABLE "${table}" VALIDATE CONSTRAINT "${name}"`);
    }
  });

  it("links User(tenantId, staffRoleId) to StaffRole(tenantId, id) ON DELETE RESTRICT (never SET NULL), NOT VALID then validated", () => {
    const sql = squash(executable());
    expect(sql).toContain(`ADD COLUMN "staffRoleId" TEXT`);
    expect(sql).toContain(`ADD COLUMN "staffRoleBasisName" TEXT`);
    expect(sql).toContain(
      `ALTER TABLE "User" ADD CONSTRAINT "User_tenantId_staffRoleId_fkey" FOREIGN KEY ("tenantId", "staffRoleId") REFERENCES "StaffRole"("tenantId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT NOT VALID`,
    );
    expect(sql).toContain(
      `ALTER TABLE "User" VALIDATE CONSTRAINT "User_tenantId_staffRoleId_fkey"`,
    );
    expect(sql).not.toMatch(/SET NULL/);
    expect(sql).toContain(
      `CREATE INDEX "User_tenantId_staffRoleId_idx" ON "User"("tenantId", "staffRoleId")`,
    );
  });

  it("creates users unlinked and locks a user's tenantId while a role link is set before or after the write (trigger, after the validations)", () => {
    const sql = squash(executable());
    const fn = squash((executable().match(FUNCTION_BLOCK) ?? [""])[0]);
    expect(fn).toContain(
      `CREATE FUNCTION "user_staff_role_tenant_lock"() RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $$`,
    );
    expect(fn).toContain(
      `IF NEW."tenantId" IS DISTINCT FROM OLD."tenantId" AND (OLD."staffRoleId" IS NOT NULL OR NEW."staffRoleId" IS NOT NULL) THEN RAISE EXCEPTION 'user_staff_role_tenant_lock' USING ERRCODE = '23514'`,
    );
    // a user is created unlinked: an INSERT carrying a link is refused before any UPDATE rule is read
    expect(fn).toContain(
      `IF TG_OP = 'INSERT' THEN IF NEW."staffRoleId" IS NOT NULL THEN RAISE EXCEPTION 'user_staff_role_tenant_lock' USING ERRCODE = '23514'; END IF; RETURN NEW; END IF;`,
    );
    // and no direct write (trigger depth 1) sets it to NULL; the Tenant ON DELETE SET NULL cascade (depth 2) still may
    expect(fn).toContain(
      `IF OLD."tenantId" IS NOT NULL AND NEW."tenantId" IS NULL AND pg_trigger_depth() = 1 THEN RAISE EXCEPTION 'user_staff_role_tenant_lock' USING ERRCODE = '23514'`,
    );
    expect(fn).toContain("RETURN NEW;");
    const trigger = `CREATE TRIGGER "User_staffRole_tenant_lock" BEFORE INSERT OR UPDATE OF "tenantId", "staffRoleId" ON "User" FOR EACH ROW EXECUTE FUNCTION "user_staff_role_tenant_lock"()`;
    expect(sql).toContain(trigger);
    expect(sql.indexOf(trigger)).toBeGreaterThan(
      sql.indexOf(`VALIDATE CONSTRAINT "SurfaceLayout_tenant_scope_chk"`),
    );
    expect(sql.indexOf(trigger)).toBeLessThan(sql.lastIndexOf("COMMIT;"));
    const header = raw()
      .split("\n")
      .filter((l) => l.startsWith("--"))
      .join("\n");
    expect(header).toContain(`DROP TRIGGER "User_staffRole_tenant_lock" ON "User"`);
    expect(header).toContain(`DROP FUNCTION "user_staff_role_tenant_lock"()`);
  });

  it("makes every capability array NOT NULL DEFAULT '{}' on both tables, and leaves the deny-list default alone", () => {
    const sql = squash(executable());
    const caps = sql.match(/"(denied|granted)Capabilities" TEXT\[\] NOT NULL DEFAULT '\{\}'/g);
    expect(caps).toHaveLength(4);
    expect(sql).not.toMatch(/"deniedPermissionGroups"/);
    expect(sql).toContain(
      `"deniedGroups" "OperatorPermissionGroup"[] NOT NULL DEFAULT ARRAY['BAD_DEBT']::"OperatorPermissionGroup"[]`,
    );
  });

  it("creates the unique indexes the tables are keyed by", () => {
    const sql = squash(executable());
    expect(sql).toContain(
      `CREATE UNIQUE INDEX "StaffRole_tenantId_name_key" ON "StaffRole"("tenantId", "name")`,
    );
    expect(sql).toContain(
      `CREATE UNIQUE INDEX "StaffRole_tenantId_id_key" ON "StaffRole"("tenantId", "id")`,
    );
    expect(sql).toContain(
      `CREATE UNIQUE INDEX "SurfaceLayout_tenantId_surface_scope_scopeId_key" ON "SurfaceLayout"("tenantId", "surface", "scope", "scopeId")`,
    );
    expect(sql).toContain(`CREATE INDEX "StaffRole_tenantId_idx" ON "StaffRole"("tenantId")`);
  });

  it("creates both enums with the schema's values", () => {
    const sql = squash(executable());
    expect(sql).toContain(`CREATE TYPE "SurfaceKind" AS ENUM ('NAV', 'DASHBOARD')`);
    expect(sql).toContain(`CREATE TYPE "SurfaceScope" AS ENUM ('TENANT', 'ROLE', 'USER')`);
  });

  // Folder 1 is applied on prod, so its header is frozen: it names folder 2 by the pre-rename name 20261201000900 (renamed to
  // 20261202000200 on 12-02, then 20261206000300 so it sorts after every applied folder; editing an applied file breaks its checksum).
  it("documents lock profile, deploy order (folder 2, pre-rename 20261201000900) and rollback in its header", () => {
    const header = raw()
      .split("\n")
      .filter((l) => l.startsWith("--"))
      .join("\n");
    expect(header).toMatch(/LOCK PROFILE/);
    expect(header).toMatch(/DEPLOY ORDER/);
    expect(header).toContain("20261201000900_counter_group_stamp");
    expect(header).not.toContain("20261201000200");
    expect(header).toMatch(/Rollback/);
  });
});
