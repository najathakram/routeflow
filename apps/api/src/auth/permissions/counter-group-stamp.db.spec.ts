/**
 * W-1496 T3a-2, real Postgres: the data stamp of migration 20261201000900_counter_group_stamp, applied to fixtures. The UPDATE is
 * read out of the migration file itself, so this proves the shipped SQL, not a copy.
 *
 * Runs only under `npm run local:test:db` (a fresh database, every migration applied). Throwaway `qa-*` tenant, acme names.
 */
import { readFileSync } from "fs";
import { join } from "path";
import { randomUUID } from "crypto";
import { UserRole } from "@prisma/client";
import { PrismaService } from "../../prisma/prisma.service";
import { TenantContextService } from "../../tenant/tenant-context.service";
import { describeDb, requireLocalDatabaseUrl } from "../../common/testing/db-spec";
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../../scripts/lib/test-tenants.cjs");

const RUN_SUFFIX = randomUUID().slice(0, 8);
const STAMP_SQL = readFileSync(
  join(
    __dirname,
    "..",
    "..",
    "..",
    "prisma",
    "migrations",
    "20261201000900_counter_group_stamp",
    "migration.sql",
  ),
  "utf8",
)
  .split("\n")
  .filter((l) => !l.trim().startsWith("--"))
  .join("\n")
  .match(/UPDATE "User"[\s\S]*?;/)![0];

describeDb("COUNTER stamp (20261201000900) — real Postgres (W-1496 T3a-2)", () => {
  let prisma: PrismaService;
  let tenantId: string;

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    prisma = new PrismaService(new TenantContextService());
    await prisma.$connect();
    const slug = assertTestTenant(`qa-counter-${RUN_SUFFIX}`, "counter-group-stamp.db.spec.ts");
    const tenant = await prisma.tenant.create({ data: { slug, name: `Acme counter ${slug}` } });
    tenantId = tenant.id;
  });

  afterAll(async () => {
    await prisma.user.deleteMany({ where: { tenantId } }).catch(() => undefined);
    await prisma.tenant.delete({ where: { id: tenantId } }).catch(() => undefined);
    await prisma?.$disconnect();
  });

  const make = (tag: string, role: UserRole, denied: string[]) =>
    prisma.user.create({
      data: {
        tenantId,
        role,
        username: `counter-${tag}-${RUN_SUFFIX}`,
        email: `counter-${tag}-${RUN_SUFFIX}@example.test`,
        deniedPermissionGroups: denied,
      } as never,
    });
  const read = (id: string) => prisma.user.findUniqueOrThrow({ where: { id } });

  it("stamps COUNTER and bumps the version only where ORDERS is denied, and a second run changes nothing", async () => {
    const withOrders = await make("o", UserRole.OPERATOR, ["BAD_DEBT", "ORDERS"]);
    const without = await make("n", UserRole.OPERATOR, ["BAD_DEBT"]);
    const already = await make("a", UserRole.OPERATOR, ["ORDERS", "COUNTER"]);
    const driver = await make("d", UserRole.DRIVER, ["ORDERS"]);
    const counterOnly = await make("c", UserRole.OPERATOR, ["COUNTER"]);
    const dupOrders = await make("dd", UserRole.OPERATOR, ["ORDERS", "ORDERS"]);
    const before = {
      withOrders: await read(withOrders.id),
      without: await read(without.id),
      already: await read(already.id),
      driver: await read(driver.id),
      counterOnly: await read(counterOnly.id),
      dupOrders: await read(dupOrders.id),
    };

    await prisma.$executeRawUnsafe(STAMP_SQL);

    const a = await read(withOrders.id);
    expect(a.deniedPermissionGroups).toEqual(["BAD_DEBT", "ORDERS", "COUNTER"]);
    expect(a.permissionsVersion).toBe(before.withOrders.permissionsVersion + 1);

    const b = await read(without.id);
    expect(b.deniedPermissionGroups).toEqual(["BAD_DEBT"]);
    expect(b.permissionsVersion).toBe(before.without.permissionsVersion);

    const c = await read(already.id);
    expect(c.deniedPermissionGroups).toEqual(["ORDERS", "COUNTER"]);
    expect(c.permissionsVersion).toBe(before.already.permissionsVersion);

    // no role filter: a non-operator that denies ORDERS is stamped too
    const d = await read(driver.id);
    expect(d.deniedPermissionGroups).toEqual(["ORDERS", "COUNTER"]);
    expect(d.permissionsVersion).toBe(before.driver.permissionsVersion + 1);

    // a COUNTER deny without ORDERS is left exactly as it was
    const e = await read(counterOnly.id);
    expect(e.deniedPermissionGroups).toEqual(["COUNTER"]);
    expect(e.permissionsVersion).toBe(before.counterOnly.permissionsVersion);

    // a duplicated ORDERS gets ONE COUNTER, one version bump
    const f = await read(dupOrders.id);
    expect(f.deniedPermissionGroups).toEqual(["ORDERS", "ORDERS", "COUNTER"]);
    expect(f.permissionsVersion).toBe(before.dupOrders.permissionsVersion + 1);

    // idempotent (relies on the serial DB runner: no other spec writes these rows in between)
    await prisma.$executeRawUnsafe(STAMP_SQL);
    for (const [id, snap] of [
      [withOrders.id, a],
      [without.id, b],
      [already.id, c],
      [driver.id, d],
      [counterOnly.id, e],
      [dupOrders.id, f],
    ] as const) {
      const again = await read(id);
      expect(again.deniedPermissionGroups).toEqual(snap.deniedPermissionGroups);
      expect(again.permissionsVersion).toBe(snap.permissionsVersion);
    }
  });
});
