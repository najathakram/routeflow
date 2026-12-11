/**
 * W-1934: real-Postgres proof of the customers list `exactName` filter (the sale pickers' "is this name taken" lookup):
 *   - trimmed and case-insensitive; `_` and `%` in a name are plain characters, never wildcards;
 *   - it combines with the walk-in, removed and status filters;
 *   - another tenant's customer of the same name is never returned.
 *
 * SAFETY: two throwaway `qa-w1934-<run>-a|b` tenants (`assertTestTenant`). `afterAll` deletes exactly their rows, in
 * FK order. Collected only by `jest.db.config.js`; run via `npm run local:test:db`.
 */
import { randomUUID } from "crypto";
import { Logger } from "@nestjs/common";
import { PrismaClient, UserStatus } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { Pool } from "pg";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { CustomersService } from "./customers.service";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

describeDb("W-1934 — customers list exactName on real Postgres", () => {
  let pool: Pool;
  let raw: PrismaClient;
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let customers: CustomersService;
  const run = randomUUID().slice(0, 8);
  const slugs = ["a", "b"].map((s) =>
    assertTestTenant(`qa-w1934-${run}-${s}`, "customers.exact-name.db.spec.ts"),
  );
  let tenantA = "";
  let tenantB = "";
  let n = 0;

  async function customer(
    tenantId: string,
    businessName: string,
    extra: {
      status?: UserStatus;
      isWalkIn?: boolean;
      deletedAt?: Date;
    } = {},
  ) {
    n += 1;
    const u = await raw.user.create({
      data: {
        email: `c${n}-${run}@example.test`,
        username: `w1934-${n}-${run}`,
        role: "CUSTOMER",
        tenantId,
        status: extra.status ?? UserStatus.ACTIVE,
      },
    });
    return raw.customer.create({
      data: {
        userId: u.id,
        tenantId,
        businessName,
        contactName: "Acme Buyer",
        isWalkIn: extra.isWalkIn,
        deletedAt: extra.deletedAt,
      },
    });
  }

  const find = async (tenantId: string, query: Record<string, unknown>) =>
    (await tenantCtx.run(tenantId, () => customers.findAll({ limit: 20, ...query } as never)))
      .data as { businessName: string }[];
  const names = async (tenantId: string, query: Record<string, unknown>) =>
    (await find(tenantId, query)).map((c) => c.businessName).sort();

  beforeAll(async () => {
    pool = new Pool({ connectionString: requireLocalDatabaseUrl() });
    raw = new PrismaClient({ adapter: new PrismaPg(pool) });
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();
    customers = Object.assign(Object.create(CustomersService.prototype), {
      prisma,
      logger: new Logger("w1934-customers"),
    });
    tenantA = (await raw.tenant.create({ data: { slug: slugs[0], name: `W1934 ${slugs[0]}` } })).id;
    tenantB = (await raw.tenant.create({ data: { slug: slugs[1], name: `W1934 ${slugs[1]}` } })).id;
  }, 120_000);

  afterAll(async () => {
    const tenantId = { in: [tenantA, tenantB].filter(Boolean) };
    await raw.customer.deleteMany({ where: { tenantId } });
    await raw.user.deleteMany({ where: { tenantId } });
    await raw.tenant.deleteMany({ where: { id: tenantId } });
    await prisma.$disconnect();
    await raw.$disconnect();
    await pool.end();
  }, 120_000);

  it("matches the whole name, trimmed and case-insensitively, never a part of it", async () => {
    const name = `Acme Ltd ${run}`;
    await customer(tenantA, name);
    await customer(tenantA, `${name} Wholesale`);
    expect(await names(tenantA, { exactName: `  ${name.toUpperCase()} ` })).toEqual([name]);
    expect(await names(tenantA, { exactName: `Acme Ltd` })).toEqual([]);
  }, 60_000);

  it("treats _ and % as plain characters, not wildcards", async () => {
    const under = `Acme_Ltd ${run}`;
    const pct = `Acme%Ltd ${run}`;
    await customer(tenantA, under);
    await customer(tenantA, `AcmeXLtd ${run}`);
    await customer(tenantA, pct);
    await customer(tenantA, `Acme Big Ltd ${run}`);
    expect(await names(tenantA, { exactName: under })).toEqual([under]);
    expect(await names(tenantA, { exactName: pct })).toEqual([pct]);
  }, 60_000);

  it("combines with the status, walk-in and removed filters", async () => {
    const name = `Acme Held ${run}`;
    await customer(tenantA, name, { status: UserStatus.INACTIVE });
    await customer(tenantA, name, { status: UserStatus.SUSPENDED });
    await customer(tenantA, name, { isWalkIn: true });
    await customer(tenantA, name, { deletedAt: new Date("2026-01-01T00:00:00.000Z") });
    expect(await find(tenantA, { exactName: name })).toHaveLength(2); // the walk-in and the removed one are not listed
    expect(await find(tenantA, { exactName: name, status: "INACTIVE" })).toHaveLength(1);
    expect(await find(tenantA, { exactName: name, status: "SUSPENDED" })).toHaveLength(1);
    expect(await find(tenantA, { exactName: name, status: "ACTIVE" })).toHaveLength(0);
  }, 60_000);

  it("never returns another tenant's customer of the same name", async () => {
    const name = `Acme Shared ${run}`;
    await customer(tenantA, name);
    await customer(tenantB, name);
    expect(await find(tenantA, { exactName: name })).toHaveLength(1);
    expect(await find(tenantB, { exactName: name })).toHaveLength(1);
    const a = await tenantCtx.run(tenantA, () => customers.findAll({ exactName: name } as never));
    expect(a.meta.total).toBe(1);
  }, 60_000);
});
