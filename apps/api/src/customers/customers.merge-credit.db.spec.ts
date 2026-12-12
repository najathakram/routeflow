import { randomUUID } from "crypto";
import { Logger } from "@nestjs/common";
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { Pool } from "pg";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { PolicyService } from "../policy/policy.service";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { CustomersService } from "./customers.service";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

/**
 * W-1963 C2, real Postgres: a merge (a correction site: the merge always lands) that takes the kept customer over their limit
 * records one CREDIT_LIMIT_WATCH row. Throwaway `qa-w1963mg-*` tenant (`assertTestTenant`), dummy data; `afterAll` deletes
 * exactly its rows. Collected only by `jest.db.config.js`.
 */
describeDb("W-1963 C2: a customer merge records an over-limit take - real Postgres", () => {
  let pool: Pool;
  let raw: PrismaClient;
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let customers: CustomersService;
  let tenantId = "";
  const run = randomUUID().slice(0, 8);
  const slug = assertTestTenant(`qa-w1963mg-${run}`, "customers.merge-credit.db.spec.ts");

  beforeAll(async () => {
    pool = new Pool({ connectionString: requireLocalDatabaseUrl() });
    raw = new PrismaClient({ adapter: new PrismaPg(pool) });
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();
    tenantId = (await raw.tenant.create({ data: { slug, name: `W1963 ${slug}` } })).id;
    await raw.policyValue.create({
      data: {
        tenantId,
        key: "credit.limitMode",
        scopeType: "TENANT",
        value: "watch",
        reason: "W-1963 C2 spec",
      },
    });
    customers = Object.assign(Object.create(CustomersService.prototype), {
      prisma,
      logger: new Logger("w1963-merge"),
      policies: new PolicyService(prisma as never),
      entitlements: { hasFlag: async () => true },
    });
  }, 120_000);

  afterAll(async () => {
    await raw.auditLog.deleteMany({ where: { tenantId } });
    await raw.order.deleteMany({ where: { tenantId } });
    await raw.policyValue.deleteMany({ where: { tenantId } });
    await raw.customer.deleteMany({ where: { tenantId } });
    await raw.user.deleteMany({ where: { tenantId } });
    await raw.tenant.deleteMany({ where: { id: tenantId } });
    await prisma.$disconnect();
    await raw.$disconnect();
    await pool.end();
  }, 120_000);

  const seed = async (tag: string, creditLimit: number | null) => {
    const user = await raw.user.create({
      data: {
        email: `${tag}-${run}@example.test`,
        username: `w1963-${tag}-${run}`,
        role: "CUSTOMER",
        tenantId,
      },
    });
    const customer = await raw.customer.create({
      data: {
        userId: user.id,
        businessName: `acme ${tag}`,
        contactName: tag,
        tenantId,
        creditLimit,
      },
    });
    await raw.order.create({
      data: {
        customerId: customer.id,
        status: "CONFIRMED",
        subtotal: "60.00",
        total: "60.00",
        tenantId,
      },
    });
    return customer.id;
  };

  it("a merge that takes the kept customer over the limit records one row", async () => {
    const kept = await seed("kept", 100); // 60 owed, limit 100
    const gone = await seed("gone", null); // 60 more arrives: 120 > 100
    await tenantCtx.run(tenantId, () => customers.mergeCustomers(kept, gone));
    const rows = await raw.auditLog.findMany({ where: { tenantId, action: "credit-limit.watch" } });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ entityType: "Customer", entityId: kept });
    expect(rows[0].meta).toMatchObject({ site: "customer.merge", customerId: kept, limit: 100 });
  }, 60_000);

  it("a kept customer already over the limit before the merge is judged: more arrived beyond the limit", async () => {
    const kept = await seed("kept-over", 50); // owes 60 > 50 before
    const gone = await seed("gone-over", null); // 60 more arrives
    await tenantCtx.run(tenantId, () => customers.mergeCustomers(kept, gone));
    const rows = await raw.auditLog.findMany({
      where: { tenantId, action: "credit-limit.watch", entityId: kept },
    });
    expect(rows).toHaveLength(1);
  }, 60_000);

  it("a merge that keeps the kept customer under the limit records nothing", async () => {
    const kept = await seed("kept-under", 1000);
    const gone = await seed("gone-under", null);
    await tenantCtx.run(tenantId, () => customers.mergeCustomers(kept, gone));
    const rows = await raw.auditLog.findMany({
      where: { tenantId, action: "credit-limit.watch", entityId: kept },
    });
    expect(rows).toHaveLength(0);
  }, 60_000);
});
