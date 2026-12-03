/**
 * W-1473 C7: the "Customer credit held" report against real Postgres. The unit spec pins the arithmetic; this proves
 * the real queries (the two `distinct customerId` reads, the tenant-scoped client) hand it the right rows, and that
 * another business's credit never enters the report.
 *
 * Collected only by `jest.db.config.js` (`.db.spec.ts$`), run via `npm run local:test:db`; `requireLocalDatabaseUrl()`
 * refuses any non-local host. SAFETY: every tenant is a throwaway `qa-c7-<run>-<n>-<label>` slug approved by
 * `assertTestTenant`; `afterAll` deletes exactly the rows this run created, in FK order.
 */
import { randomUUID } from "crypto";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { readCustomerCreditHeld } from "./customer-credit-held";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);
let seq = 0;

describeDb("W-1473 C7: customer credit held, real Postgres", () => {
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  const tenantIds: string[] = [];

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();
  });

  afterAll(async () => {
    for (const tenantId of [...tenantIds].reverse()) {
      // eslint-disable-next-line no-await-in-loop
      await cleanup(tenantId).catch((e) => {
        console.warn(`customer-credit-held.db.spec: cleanup of tenant ${tenantId} failed: ${e}`);
      });
    }
    await prisma?.$disconnect();
  });

  async function cleanup(tenantId: string): Promise<void> {
    await prisma.creditNote.deleteMany({ where: { tenantId } });
    await prisma.advancePayment.deleteMany({ where: { tenantId } });
    await prisma.customer.deleteMany({ where: { tenantId } });
    await prisma.user.deleteMany({ where: { tenantId } });
    await prisma.tenant.delete({ where: { id: tenantId } });
  }

  async function seedTenant(label: string) {
    seq += 1;
    const slug = assertTestTenant(
      `qa-c7-${RUN}-${seq}-${label}`,
      "customer-credit-held.db.spec.ts",
    );
    const tenant = await prisma.tenant.create({ data: { slug, name: `C7 ${slug}` } });
    tenantIds.push(tenant.id);
    return tenant.id;
  }

  async function seedCustomer(tenantId: string, label: string) {
    const slug = `qa-c7-${RUN}-${label}-${randomUUID().slice(0, 4)}`;
    const user = await prisma.user.create({
      data: { email: `${slug}@example.invalid`, username: slug, role: "CUSTOMER", tenantId },
    });
    const customer = await prisma.customer.create({
      data: {
        userId: user.id,
        businessName: `Acme ${label}`,
        contactName: label,
        email: `ap-${slug}@example.invalid`,
        tenantId,
      },
    });
    return customer.id;
  }

  const advance = (tenantId: string, customerId: string, balance: number) =>
    prisma.advancePayment.create({
      data: { tenantId, customerId, amount: balance, balance, method: "CASH" },
    });
  const note = (tenantId: string, customerId: string, amount: number, n: string) =>
    prisma.creditNote.create({
      data: { tenantId, customerId, amount, creditNoteNumber: `CN-C7-${RUN}-${n}` },
    });
  const report = (tenantId: string) =>
    tenantCtx.run(tenantId, () => readCustomerCreditHeld(prisma.forTenant() as never));

  it("$100 advance + $50 note reads $150; applying $30 reads $120; a frozen advance reads 0", async () => {
    const t = await seedTenant("main");
    const c = await seedCustomer(t, "main");
    const adv = await advance(t, c, 100);
    await note(t, c, 50, "1");

    expect((await report(t)).rows).toEqual([
      { customerId: c, businessName: "Acme main", notes: 50, advances: 100, total: 150 },
    ]);

    await prisma.advancePayment.update({ where: { id: adv.id }, data: { balance: 70 } });
    expect((await report(t)).totals).toEqual({ notes: 50, advances: 70, total: 120 });

    await prisma.advancePayment.update({ where: { id: adv.id }, data: { balance: 0 } });
    expect((await report(t)).rows[0]).toMatchObject({ advances: 0, total: 50 });
  });

  it("another business's credit never enters the report, and a customer with none is left out", async () => {
    const mine = await seedTenant("mine");
    const theirs = await seedTenant("theirs");
    const c = await seedCustomer(mine, "holder");
    await seedCustomer(mine, "nocredit");
    await advance(mine, c, 25);
    const other = await seedCustomer(theirs, "other");
    await advance(theirs, other, 999);
    await note(theirs, other, 500, "x");

    const r = await report(mine);
    expect(r.rows.map((x) => x.customerId)).toEqual([c]);
    expect(r.totals.total).toBe(25);
  });
});
