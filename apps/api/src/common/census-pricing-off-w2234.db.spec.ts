/**
 * DB-lane spec for scripts/census-pricing-off-w2234.mjs (W-2357): the real script runs as a child process against the
 * lane's database. The SQL predicate is proved equal to the app's rule (`maySeeCost` over `operatorDeniedGroups` over
 * `OperatorPermissionsService.effective`) on every active operator in the database, never by reading the two.
 */
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { Pool } from "pg";
import { PrismaPg } from "@prisma/adapter-pg";
import { OperatorPermissionGroup, PrismaClient, UserRole } from "@prisma/client";
import { operatorDeniedGroups } from "../auth/permissions/operator-denied-groups";
import { maySeeCost } from "./cost-fields";
import { describeDb, requireLocalDatabaseUrl } from "./testing/db-spec";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const API_DIR = path.resolve(__dirname, "../..");
const SCRIPT = path.join(API_DIR, "scripts/census-pricing-off-w2234.mjs");

type Row = {
  tenant_class: string;
  tenants_with_pricing_off_operator: string;
  operators_pricing_off: string;
  operators: string;
};

describeDb("census-pricing-off-w2234 (db)", () => {
  const url = requireLocalDatabaseUrl();
  const prisma = new PrismaClient({ adapter: new PrismaPg(new Pool({ connectionString: url })) });
  const run = randomUUID().slice(0, 8);
  const tenantIds: string[] = [];

  function census() {
    const env: NodeJS.ProcessEnv = { ...process.env, DATABASE_URL: url };
    for (const k of Object.keys(env)) {
      if (k.startsWith("RAILWAY_") || k.startsWith("POSTGRES_")) delete env[k];
    }
    const res = spawnSync(process.execPath, [SCRIPT], { encoding: "utf8", env });
    expect(res.status).toBe(0);
    return {
      stdout: res.stdout,
      stderr: res.stderr,
      rows: (JSON.parse(res.stdout) as { pricing_off: Row[] }).pricing_off,
    };
  }
  const pick = (rows: Row[], cls: string) => {
    const r = rows.find((x) => x.tenant_class === cls);
    return {
      tenants: Number(r?.tenants_with_pricing_off_operator ?? 0),
      off: Number(r?.operators_pricing_off ?? 0),
      all: Number(r?.operators ?? 0),
    };
  };

  afterAll(async () => {
    await prisma.user.deleteMany({ where: { tenantId: { in: tenantIds } } });
    await prisma.tenant.deleteMany({ where: { id: { in: tenantIds } } });
    await prisma.$disconnect();
  });

  it("an OPERATOR with PRICING denied on a test tenant is counted; TENANT_ADMIN and an operator holding PRICING are not; the count equals maySeeCost=false over the same users", async () => {
    const before = census();
    const slug = assertTestTenant(`qa-w2357-pricing-${run}`, "census-pricing-off-w2234.db.spec.ts");
    const tenant = await prisma.tenant.create({ data: { slug, name: slug } });
    tenantIds.push(tenant.id);
    const mk = (
      key: string,
      role: UserRole,
      denied: OperatorPermissionGroup[],
      extra: Record<string, unknown> = {},
    ) =>
      prisma.user.create({
        data: {
          email: `${key}-${run}@example.invalid`,
          username: `${key}-${run}`,
          role,
          tenantId: tenant.id,
          deniedPermissionGroups: denied,
          ...extra,
        } as never,
      });
    await mk("off", "OPERATOR", ["PRICING", "BAD_DEBT"]); // counted
    await mk("off2", "OPERATOR", ["PRICING"]); // counted
    await mk("default", "OPERATOR", ["BAD_DEBT"]); // holds PRICING
    await mk("empty", "OPERATOR", []); // holds PRICING
    await mk("admin", "TENANT_ADMIN", ["PRICING"]); // never counted: admins always see cost
    await mk("inactive", "OPERATOR", ["PRICING"], { status: "INACTIVE" }); // not active
    await mk("gone", "OPERATOR", ["PRICING"], { deletedAt: new Date() }); // deleted

    const out = census();
    const b = pick(before.rows, "test");
    const a = pick(out.rows, "test");
    expect(a.tenants - b.tenants).toBe(1);
    expect(a.off - b.off).toBe(2);
    expect(a.all - b.all).toBe(4);

    // The SQL predicate equals the app rule over every active operator in the database.
    const operators = await prisma.user.findMany({
      where: { role: "OPERATOR", status: "ACTIVE", deletedAt: null },
      select: { id: true, tenantId: true, role: true },
    });
    let appOff = 0;
    for (const u of operators) {
      const denied = await operatorDeniedGroups(prisma as never, {
        sub: u.id,
        tenantId: u.tenantId,
        role: u.role,
      });
      if (!maySeeCost({ role: u.role, deniedGroups: denied })) appOff += 1;
    }
    const sqlOff = out.rows.reduce((n, r) => n + Number(r.operators_pricing_off), 0);
    const sqlAll = out.rows.reduce((n, r) => n + Number(r.operators), 0);
    expect(sqlAll).toBe(operators.length);
    expect(sqlOff).toBe(appOff);

    // Counts only.
    expect(out.stdout + out.stderr).not.toContain(slug);
    expect(out.stdout + out.stderr).not.toContain(tenant.id);
    expect(out.stdout + out.stderr).not.toContain("example.invalid");
    expect(out.stderr).toContain("(READ ONLY)");
  });
});
