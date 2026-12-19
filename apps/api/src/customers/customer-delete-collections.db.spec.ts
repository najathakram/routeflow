/**
 * W-2358, real Postgres: a customer delete removes the customer's collections rows. CollectionEntry,
 * CustomerCollectionState and InvoiceFollowUpState hold RESTRICT foreign keys, and no customer delete path removed them,
 * so a customer with a logged contact (or a draft invoice carrying a promise) could not be deleted.
 * Rows are seeded through the real FollowUpService (the one production writer); the one stray row (an entry on another
 * customer's live invoice, the shape an invoice customer move leaves) is re-pointed by a raw update.
 * Throwaway `qa-w2358c-*` tenants (`assertTestTenant`), dummy data; `afterAll` deletes exactly their rows.
 * Collected only by `jest.db.config.js`.
 */
import { randomUUID } from "crypto";
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { Pool } from "pg";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { FollowUpService } from "../collections/follow-up.service";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { CustomersService } from "./customers.service";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const TODAY = "2030-01-01";
const PROMISE_DAY = "2030-01-15";
const RUN = randomUUID().slice(0, 8);

describeDb("W-2358: a customer delete removes collections rows - real Postgres", () => {
  let pool: Pool;
  let raw: PrismaClient;
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let customers: CustomersService;
  let followUp: FollowUpService;
  const tenantIds: string[] = [];
  let seq = 0;

  beforeAll(async () => {
    pool = new Pool({ connectionString: requireLocalDatabaseUrl() });
    raw = new PrismaClient({ adapter: new PrismaPg(pool) });
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();
    followUp = new FollowUpService(prisma);
    const stub = {} as never;
    customers = new CustomersService(
      prisma,
      { get: () => null } as never,
      stub,
      stub,
      stub,
      { can: async () => false } as never, // EntitlementAuthority (#2241)
      stub,
      {
        reverseInvoiceEntries: jest.fn().mockResolvedValue(undefined),
        settleRegulatedLedger: jest.fn().mockResolvedValue({ written: 0, amendedPeriod: null }),
      } as never,
      stub,
    );
  }, 120_000);

  afterAll(async () => {
    const swallow = () => undefined;
    for (const tenantId of tenantIds) {
      const w = { where: { tenantId } };
      await raw.collectionEntry.deleteMany(w).catch(swallow);
      await raw.invoiceFollowUpState.deleteMany(w).catch(swallow);
      await raw.customerCollectionState.deleteMany(w).catch(swallow);
      await raw.auditLog.deleteMany(w).catch(swallow);
      await raw.invoice.deleteMany(w).catch(swallow);
      await raw.customerLink.deleteMany(w).catch(swallow);
      await raw.customer.deleteMany(w).catch(swallow);
      await raw.user.deleteMany(w).catch(swallow);
      await raw.tenant.deleteMany({ where: { id: tenantId } }).catch(swallow);
    }
    await prisma?.$disconnect();
    await raw?.$disconnect();
    await pool?.end();
  }, 120_000);

  async function world() {
    seq += 1;
    const slug = assertTestTenant(
      `qa-w2358c-${RUN}-${seq}`,
      "customer-delete-collections.db.spec.ts",
    );
    const tenantId = (await raw.tenant.create({ data: { slug, name: `W2358 ${slug}` } })).id;
    tenantIds.push(tenantId);
    return { tenantId, slug };
  }
  type World = Awaited<ReturnType<typeof world>>;

  const seedCustomer = async (w: World, tag: string) => {
    const user = await raw.user.create({
      data: {
        email: `${tag}-${w.slug}@example.test`,
        username: `${tag}-${w.slug}`,
        role: "CUSTOMER",
        tenantId: w.tenantId,
      },
    });
    return (
      await raw.customer.create({
        data: {
          userId: user.id,
          businessName: `acme ${tag}`,
          contactName: tag,
          tenantId: w.tenantId,
        },
      })
    ).id;
  };

  const seedInvoice = (w: World, customerId: string, tag: string, status: "DRAFT" | "SENT") =>
    raw.invoice.create({
      data: {
        tenantId: w.tenantId,
        customerId,
        invoiceNumber: `INV-W2358C-${RUN}-${tag}-${seq}`,
        status,
        subtotal: 40,
        total: 40,
      },
    });

  const draftWithPromise = async (w: World, customerId: string, tag: string) => {
    const draft = await seedInvoice(w, customerId, tag, "DRAFT");
    await tenantCtx.run(w.tenantId, async () => {
      await followUp.logContact("staff-1", { customerId, invoiceId: draft.id, channel: "CALL" });
      await followUp.recordPromise(
        "staff-1",
        { invoiceId: draft.id, amount: 40, date: PROMISE_DAY },
        TODAY,
      );
    });
    return draft;
  };

  it("deleteCustomer removes an account-level contact and its state", async () => {
    const w = await world();
    const c = await seedCustomer(w, "a1");
    await tenantCtx.run(w.tenantId, () =>
      followUp.logContact("staff-1", { customerId: c, channel: "CALL" }),
    );
    expect(await raw.collectionEntry.count({ where: { customerId: c } })).toBe(1);
    expect(await raw.customerCollectionState.count({ where: { customerId: c } })).toBe(1);

    // Today (claim): customer.delete trips the RESTRICT FKs -> a 409 on every retry.
    await tenantCtx.run(w.tenantId, () => customers.deleteCustomer(c));

    expect(await raw.customer.findUnique({ where: { id: c } })).toBeNull();
    expect(await raw.collectionEntry.count({ where: { tenantId: w.tenantId } })).toBe(0);
    expect(await raw.customerCollectionState.count({ where: { tenantId: w.tenantId } })).toBe(0);
  }, 60_000);

  it("deleteCustomer re-points an entry on another customer's live invoice to that customer", async () => {
    const w = await world();
    const gone = await seedCustomer(w, "a2");
    const keeper = await seedCustomer(w, "b2");
    const liveInv = await seedInvoice(w, keeper, "live", "SENT");
    await tenantCtx.run(w.tenantId, () =>
      followUp.logContact("staff-1", {
        customerId: keeper,
        invoiceId: liveInv.id,
        channel: "CALL",
      }),
    );
    // The stray shape: the entry names the customer that is about to be deleted, the invoice stays with the keeper.
    const stray = await raw.collectionEntry.findFirstOrThrow({ where: { invoiceId: liveInv.id } });
    await raw.collectionEntry.update({ where: { id: stray.id }, data: { customerId: gone } });

    await tenantCtx.run(w.tenantId, () => customers.deleteCustomer(gone));

    expect(await raw.customer.findUnique({ where: { id: gone } })).toBeNull();
    const after = await raw.collectionEntry.findUniqueOrThrow({ where: { id: stray.id } });
    expect(after.customerId).toBe(keeper);
    expect(after.invoiceId).toBe(liveInv.id);
  }, 60_000);

  it("deleteAllCustomers with a draft promise succeeds", async () => {
    const w = await world();
    const c = await seedCustomer(w, "a3");
    await draftWithPromise(w, c, "d3");

    // Today (claim): invoice.deleteMany trips the RESTRICT FKs -> a raw P2003 (500).
    await tenantCtx.run(w.tenantId, () => customers.deleteAllCustomers());

    expect(await raw.customer.count({ where: { tenantId: w.tenantId } })).toBe(0);
    expect(await raw.invoice.count({ where: { tenantId: w.tenantId } })).toBe(0);
    expect(await raw.collectionEntry.count({ where: { tenantId: w.tenantId } })).toBe(0);
    expect(await raw.invoiceFollowUpState.count({ where: { tenantId: w.tenantId } })).toBe(0);
    expect(await raw.customerCollectionState.count({ where: { tenantId: w.tenantId } })).toBe(0);
  }, 60_000);

  it("the imported cleanup succeeds and leaves other customers' entries unchanged", async () => {
    const w = await world();
    const gone = await seedCustomer(w, "a4");
    const kept = await seedCustomer(w, "k4");
    // An ACTIVE buyer link keeps a customer out of the cleanup.
    await raw.customerLink.create({
      data: { customerId: kept, tenantId: w.tenantId, status: "ACTIVE" },
    });
    await draftWithPromise(w, gone, "d4");
    await tenantCtx.run(w.tenantId, () =>
      followUp.logContact("staff-1", { customerId: kept, channel: "EMAIL" }),
    );
    const keptBefore = await raw.collectionEntry.findMany({
      where: { customerId: kept },
      orderBy: { id: "asc" },
    });
    expect(keptBefore).toHaveLength(1);

    // Today (claim): the draft's entries trip the RESTRICT FK -> a raw P2003 (500).
    const res = await tenantCtx.run(w.tenantId, () => customers.runImportedCustomersCleanup());

    expect(res).toEqual({ deleted: 1, preserved: 1 });
    expect(await raw.customer.findUnique({ where: { id: gone } })).toBeNull();
    expect(await raw.customer.findUnique({ where: { id: kept } })).not.toBeNull();
    expect(
      await raw.collectionEntry.findMany({ where: { customerId: kept }, orderBy: { id: "asc" } }),
    ).toEqual(keptBefore);
    expect(await raw.customerCollectionState.count({ where: { customerId: kept } })).toBe(1);
    expect(await raw.collectionEntry.count({ where: { customerId: gone } })).toBe(0);
  }, 60_000);
});
