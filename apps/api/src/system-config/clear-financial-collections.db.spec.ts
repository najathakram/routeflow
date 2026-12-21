/**
 * W-2358, real Postgres: the tenant financial-data wipe deletes every invoice of the tenant, and CollectionEntry /
 * InvoiceFollowUpState hold RESTRICT foreign keys to Invoice, so a tenant that had logged a contact or a promise could not
 * be wiped (a raw P2003 rolled the whole wipe back). The wipe keeps the customers, so it keeps the contact log too: it
 * detaches this tenant's entries (invoiceId null) and drops the follow-up state of the deleted invoices. A second tenant
 * is seeded the same way and must be left untouched. Rows are seeded through the real FollowUpService.
 * Throwaway `qa-w2358w-*` tenants (`assertTestTenant`), dummy data. Collected only by `jest.db.config.js`.
 */
import { randomUUID } from "crypto";
import { ConfigService } from "@nestjs/config";
import { Test } from "@nestjs/testing";
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { Pool } from "pg";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { FollowUpService } from "../collections/follow-up.service";
import { EmailService } from "../email/email.service";
import { PrismaService } from "../prisma/prisma.service";
import { quickKeysSettingsStubProvider } from "../testing/quick-keys-settings-stub";
import { TenantContextService } from "../tenant/tenant-context.service";
import { SettingsController } from "./settings.controller";
import { SystemConfigService } from "./system-config.service";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);
const TODAY = "2030-01-01";
const PROMISE_DAY = "2030-01-15";

describeDb("W-2358: the financial-data wipe detaches the contact log (real Postgres)", () => {
  let pool: Pool;
  let raw: PrismaClient;
  let svc: PrismaService;
  let ctx: TenantContextService;
  let settings: SettingsController;
  let followUp: FollowUpService;
  const tenantIds: string[] = [];
  let seq = 0;

  beforeAll(async () => {
    pool = new Pool({ connectionString: requireLocalDatabaseUrl() });
    raw = new PrismaClient({ adapter: new PrismaPg(pool) } as any);
    ctx = new TenantContextService();
    svc = new PrismaService(ctx);
    await svc.$connect();
    followUp = new FollowUpService(svc);
    const mod = await Test.createTestingModule({
      controllers: [SettingsController],
      providers: [
        {
          provide: SystemConfigService,
          useValue: {
            get: jest.fn().mockResolvedValue(null),
            getAll: jest.fn().mockResolvedValue({}),
          },
        },
        { provide: ConfigService, useValue: { get: jest.fn() } },
        { provide: PrismaService, useValue: svc },
        { provide: EmailService, useValue: { send: jest.fn().mockResolvedValue(undefined) } },
        quickKeysSettingsStubProvider,
      ],
    }).compile();
    settings = mod.get(SettingsController);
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
      await raw.customer.deleteMany(w).catch(swallow);
      await raw.user.deleteMany(w).catch(swallow);
      await raw.tenant.deleteMany({ where: { id: tenantId } }).catch(swallow);
    }
    await svc?.$disconnect();
    await raw?.$disconnect();
    await pool?.end();
  }, 120_000);

  /** A tenant with one customer and one SENT invoice carrying a contact, a promise (so a follow-up state) and a customer state. */
  async function world() {
    seq += 1;
    const slug = assertTestTenant(
      `qa-w2358w-${RUN}-${seq}`,
      "clear-financial-collections.db.spec.ts",
    );
    const tenantId = (await raw.tenant.create({ data: { slug, name: `W2358 ${slug}` } })).id;
    tenantIds.push(tenantId);
    const user = await raw.user.create({
      data: {
        email: `c-${slug}@example.test`,
        username: `c-${slug}`,
        role: "CUSTOMER",
        tenantId,
      },
    });
    const customerId = (
      await raw.customer.create({
        data: { userId: user.id, businessName: `acme ${slug}`, contactName: "c", tenantId },
      })
    ).id;
    const invoice = await raw.invoice.create({
      data: {
        tenantId,
        customerId,
        invoiceNumber: `INV-W2358W-${RUN}-${seq}`,
        status: "SENT",
        subtotal: 40,
        total: 40,
      },
    });
    await ctx.run(tenantId, async () => {
      await followUp.logContact("staff-1", { customerId, invoiceId: invoice.id, channel: "CALL" });
      await followUp.recordPromise(
        "staff-1",
        { invoiceId: invoice.id, amount: 40, date: PROMISE_DAY },
        TODAY,
      );
    });
    return { tenantId, customerId, invoiceId: invoice.id };
  }

  it("the wipe detaches this tenant's entries and leaves a second tenant untouched", async () => {
    const a = await world();
    const b = await world();
    const bEntriesBefore = await raw.collectionEntry.findMany({
      where: { tenantId: b.tenantId },
      orderBy: { id: "asc" },
    });
    expect(bEntriesBefore).toHaveLength(2);
    expect(await raw.invoiceFollowUpState.count({ where: { tenantId: a.tenantId } })).toBe(1);

    // Today (claim): invoice.deleteMany trips the RESTRICT FKs -> a raw P2003 (500), the whole wipe rolls back.
    await ctx.run(a.tenantId, () =>
      settings.clearFinancialData({ confirmTenantId: a.tenantId } as any),
    );

    expect(await raw.invoice.count({ where: { tenantId: a.tenantId } })).toBe(0);
    const aEntries = await raw.collectionEntry.findMany({ where: { tenantId: a.tenantId } });
    expect(aEntries).toHaveLength(2); // the log is kept as account history
    expect(aEntries.every((e) => e.invoiceId === null && e.customerId === a.customerId)).toBe(true);
    expect(await raw.invoiceFollowUpState.count({ where: { tenantId: a.tenantId } })).toBe(0);
    expect(await raw.customerCollectionState.count({ where: { tenantId: a.tenantId } })).toBe(1);

    // The second tenant: invoice, entries (still attached) and state byte-identical.
    expect(await raw.invoice.count({ where: { tenantId: b.tenantId } })).toBe(1);
    expect(
      await raw.collectionEntry.findMany({
        where: { tenantId: b.tenantId },
        orderBy: { id: "asc" },
      }),
    ).toEqual(bEntriesBefore);
    expect(await raw.invoiceFollowUpState.count({ where: { tenantId: b.tenantId } })).toBe(1);
  }, 120_000);
});
