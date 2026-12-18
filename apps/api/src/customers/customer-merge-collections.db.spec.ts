/**
 * W-2358 (reproduction), real Postgres: a customer merge must carry the secondary's collections rows to the primary.
 * CollectionEntry / CustomerCollectionState / InvoiceFollowUpState hold RESTRICT foreign keys, and `mergeCustomers` re-points
 * nothing in them before `customer.delete`, so a customer with a logged contact or a promise cannot be merged away.
 * Rows are seeded through the real FollowUpService (the one production writer). Throwaway `qa-w2358m-*` tenant
 * (`assertTestTenant`), dummy data; `afterAll` deletes exactly its rows. Collected only by `jest.db.config.js`.
 */
import { randomUUID } from "crypto";
import { Logger } from "@nestjs/common";
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { Pool } from "pg";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { FollowUpService } from "../collections/follow-up.service";
import { PolicyService } from "../policy/policy.service";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { CustomersService } from "./customers.service";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const TODAY = "2030-01-01";
const PROMISE_DAY = "2030-01-15";

describeDb("W-2358: a customer merge moves collections rows - real Postgres", () => {
  let pool: Pool;
  let raw: PrismaClient;
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let customers: CustomersService;
  let followUp: FollowUpService;
  let tenantId = "";
  const run = randomUUID().slice(0, 8);
  const slug = assertTestTenant(`qa-w2358m-${run}`, "customer-merge-collections.db.spec.ts");

  beforeAll(async () => {
    pool = new Pool({ connectionString: requireLocalDatabaseUrl() });
    raw = new PrismaClient({ adapter: new PrismaPg(pool) });
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();
    tenantId = (await raw.tenant.create({ data: { slug, name: `W2358 ${slug}` } })).id;
    followUp = new FollowUpService(prisma);
    customers = Object.assign(Object.create(CustomersService.prototype), {
      prisma,
      logger: new Logger("w2358-merge"),
      policies: new PolicyService(prisma as never),
      entitlements: { hasFlag: async () => false },
    });
  }, 120_000);

  afterAll(async () => {
    if (tenantId) {
      await raw.collectionEntry.deleteMany({ where: { tenantId } });
      await raw.invoiceFollowUpState.deleteMany({ where: { tenantId } });
      await raw.customerCollectionState.deleteMany({ where: { tenantId } });
      await raw.auditLog.deleteMany({ where: { tenantId } });
      await raw.invoice.deleteMany({ where: { tenantId } });
      await raw.order.deleteMany({ where: { tenantId } });
      await raw.customer.deleteMany({ where: { tenantId } });
      await raw.user.deleteMany({ where: { tenantId } });
      await raw.tenant.deleteMany({ where: { id: tenantId } });
    }
    await prisma.$disconnect();
    await raw.$disconnect();
    await pool.end();
  }, 120_000);

  const seedCustomer = async (tag: string) => {
    const user = await raw.user.create({
      data: {
        email: `${tag}-${run}@example.test`,
        username: `w2358-${tag}-${run}`,
        role: "CUSTOMER",
        tenantId,
      },
    });
    const customer = await raw.customer.create({
      data: { userId: user.id, businessName: `acme ${tag}`, contactName: tag, tenantId },
    });
    return customer.id;
  };

  const seedSentInvoice = (customerId: string, tag: string) =>
    raw.invoice.create({
      data: {
        tenantId,
        customerId,
        invoiceNumber: `INV-W2358M-${run}-${tag}`,
        status: "SENT",
        subtotal: 40,
        total: 40,
      },
    });

  it("merging a customer with a logged collections contact moves its collections rows to the primary and succeeds", async () => {
    const primary = await seedCustomer("p1");
    const secondary = await seedCustomer("s1");
    const inv = await seedSentInvoice(secondary, "s1");
    await tenantCtx.run(tenantId, async () => {
      await followUp.logContact("staff-1", { customerId: secondary, channel: "CALL" });
      await followUp.recordPromise(
        "staff-1",
        { invoiceId: inv.id, amount: 40, date: PROMISE_DAY },
        TODAY,
      );
    });
    expect(await raw.customerCollectionState.count({ where: { customerId: secondary } })).toBe(1);

    // Today (claim): customer.delete trips the RESTRICT FKs -> P2003 -> ConflictException "Cannot merge customers: ...".
    await tenantCtx.run(tenantId, () => customers.mergeCustomers(primary, secondary));

    expect(await raw.customer.findUnique({ where: { id: secondary } })).toBeNull();
    const entries = await raw.collectionEntry.findMany({ where: { tenantId } });
    expect(entries.map((e) => e.kind).sort()).toEqual(["CONTACT", "PROMISE"]);
    expect(entries.every((e) => e.customerId === primary)).toBe(true);
    const state = await raw.customerCollectionState.findMany({ where: { tenantId } });
    expect(state.map((s) => s.customerId)).toEqual([primary]);
  }, 60_000);

  it("merging when both customers already have a collections state keeps one row for the primary", async () => {
    const primary = await seedCustomer("p2");
    const secondary = await seedCustomer("s2");
    await tenantCtx.run(tenantId, async () => {
      await followUp.logContact("staff-1", { customerId: primary, channel: "EMAIL" });
      await followUp.logContact("staff-1", { customerId: secondary, channel: "CALL" });
    });

    await tenantCtx.run(tenantId, () => customers.mergeCustomers(primary, secondary));

    expect(await raw.customer.findUnique({ where: { id: secondary } })).toBeNull();
    expect(await raw.collectionEntry.count({ where: { customerId: primary } })).toBe(2);
    expect(await raw.customerCollectionState.count({ where: { customerId: primary } })).toBe(1);
    expect(await raw.customerCollectionState.count({ where: { customerId: secondary } })).toBe(0);
  }, 60_000);

  const seedStaff = (tag: string) =>
    raw.user.create({
      data: {
        email: `${tag}-${run}@example.test`,
        username: `w2358-${tag}-${run}`,
        role: "OPERATOR",
        status: "ACTIVE",
        tenantId,
      },
    });

  it("the merged state keeps the primary's collector, else the secondary's, and the later last contact", async () => {
    const staffP = await seedStaff("collector-p");
    const staffS = await seedStaff("collector-s");
    // Case 1: only the secondary has a collector; the primary was contacted FIRST, the secondary LATER.
    const p1 = await seedCustomer("p3");
    const s1 = await seedCustomer("s3");
    await tenantCtx.run(tenantId, async () => {
      await followUp.logContact("staff-p", { customerId: p1, channel: "EMAIL" });
      await followUp.logContact("staff-s", { customerId: s1, channel: "CALL" });
      await followUp.setCollector("staff-s", s1, staffS.id);
    });
    const laterS = await raw.customerCollectionState.findFirstOrThrow({
      where: { customerId: s1 },
    });
    await tenantCtx.run(tenantId, () => customers.mergeCustomers(p1, s1));
    const merged1 = await raw.customerCollectionState.findMany({ where: { customerId: p1 } });
    expect(merged1).toHaveLength(1);
    expect(merged1[0].collectorUserId).toBe(staffS.id);
    expect(merged1[0].lastContactAt?.toISOString()).toBe(laterS.lastContactAt?.toISOString());
    expect(merged1[0].lastContactById).toBe("staff-s");

    // Case 2: both have a collector; the secondary was contacted FIRST, the primary LATER.
    const p2 = await seedCustomer("p4");
    const s2 = await seedCustomer("s4");
    await tenantCtx.run(tenantId, async () => {
      await followUp.logContact("staff-s", { customerId: s2, channel: "CALL" });
      await followUp.logContact("staff-p", { customerId: p2, channel: "EMAIL" });
      await followUp.setCollector("staff-p", p2, staffP.id);
      await followUp.setCollector("staff-s", s2, staffS.id);
    });
    const laterP = await raw.customerCollectionState.findFirstOrThrow({
      where: { customerId: p2 },
    });
    await tenantCtx.run(tenantId, () => customers.mergeCustomers(p2, s2));
    const merged2 = await raw.customerCollectionState.findMany({ where: { customerId: p2 } });
    expect(merged2).toHaveLength(1);
    expect(merged2[0].collectorUserId).toBe(staffP.id);
    expect(merged2[0].lastContactAt?.toISOString()).toBe(laterP.lastContactAt?.toISOString());
    expect(merged2[0].lastContactById).toBe("staff-p");
    expect(await raw.customerCollectionState.count({ where: { customerId: s2 } })).toBe(0);
  }, 60_000);
});
