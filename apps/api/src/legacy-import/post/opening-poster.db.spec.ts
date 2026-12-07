/**
 * IF-3c PR 24a, real Postgres: the poster's rows are accepted by the real Invoice, InvoiceItem and AdvancePayment tables
 * (with the advance's own audit row), a replay posts nothing, a reconcile failure leaves no row, and a second marker is
 * refused by the unique index. Throwaway `qa-if3c-pr24-<run>` business approved by `assertTestTenant`. DB lane.
 */
import { randomUUID } from "crypto";
import { Pool } from "pg";
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { describeDb, requireLocalDatabaseUrl } from "../../common/testing/db-spec";
import type { OpeningPlan, OpeningPlanItem } from "./opening-post-plan";
import { postOpeningChunk, type OpeningPosterDeps } from "./opening-poster";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../../scripts/lib/test-tenants.cjs");

describeDb("opening poster (real Postgres)", () => {
  let pool: Pool;
  let prisma: PrismaClient;
  const run = randomUUID().slice(0, 8);
  let tenantId: string;
  let customerId: string;
  let n = 0;
  const deps = (): OpeningPosterDeps => ({
    prisma: { tenantTransaction: (fn) => prisma.$transaction((tx) => fn(tx)) },
    reserveInvoiceNumber: async () => `OB-${run}-${++n}`,
    timeZone: null,
    now: () => new Date("2026-12-07T12:00:00Z"),
  });
  const item = (over: Partial<OpeningPlanItem>): OpeningPlanItem => ({
    marker: `QUICKBOOKS:${run}:inv-1`,
    kind: "INVOICE",
    sourceNumber: "Q-1",
    docDate: "2026-10-01",
    dueDate: "2026-11-01",
    amountCents: 12_345,
    state: "WILL_POST",
    ...over,
  });
  const planOf = (items: OpeningPlanItem[], stagedNetCents: number): OpeningPlan => ({
    batchId: "b-1",
    cutoverDate: "2026-11-30",
    totals: { invoices: 0, credits: 0, netCents: 0, pastDue: 0, heldCustomers: 0 },
    customers: [
      {
        customerId,
        sourceCustomerKeys: ["Acme"],
        items,
        stagedNetCents,
        sourceNetCents: stagedNetCents,
        hold: null,
      },
    ],
  });

  beforeAll(async () => {
    pool = new Pool({ connectionString: requireLocalDatabaseUrl() });
    prisma = new PrismaClient({ adapter: new PrismaPg(pool) });
    const slug = assertTestTenant(`qa-if3c-pr24-${run}`, "opening-poster.db.spec.ts");
    const t = await prisma.tenant.create({ data: { slug, name: slug } });
    tenantId = t.id;
    const u = await prisma.user.create({
      data: { email: `u-${run}@example.invalid`, username: `u-${run}`, role: "CUSTOMER", tenantId },
    });
    const c = await prisma.customer.create({
      data: { userId: u.id, businessName: "Acme Foods", contactName: "Acme", tenantId },
    });
    customerId = c.id;
  });

  afterAll(async () => {
    await prisma.auditLog.deleteMany({ where: { tenantId } });
    await prisma.invoiceItem.deleteMany({ where: { invoice: { tenantId } } });
    await prisma.invoice.deleteMany({ where: { tenantId } });
    await prisma.advancePayment.deleteMany({ where: { tenantId } });
    await prisma.customer.deleteMany({ where: { tenantId } });
    await prisma.user.deleteMany({ where: { tenantId } });
    await prisma.tenant.deleteMany({ where: { id: tenantId } });
    await prisma.$disconnect();
    await pool.end();
  });

  const credit = item({
    marker: `QUICKBOOKS:${run}:cm-1`,
    kind: "CREDIT",
    sourceNumber: "CM-1",
    amountCents: 2_000,
  });

  it("a reconcile failure leaves no invoice, no advance and no audit row", async () => {
    await expect(
      postOpeningChunk(deps(), { tenantId, plan: planOf([item({}), credit], 10_345 + 1) }),
    ).rejects.toMatchObject({ code: "RECONCILE_FAILED" });
    expect(await prisma.invoice.count({ where: { tenantId } })).toBe(0);
    expect(await prisma.advancePayment.count({ where: { tenantId } })).toBe(0);
    expect(await prisma.auditLog.count({ where: { tenantId } })).toBe(0);
  });

  it("posts the invoice and the credit, then a replay posts nothing", async () => {
    const plan = planOf([item({}), credit], 10_345);
    const first = await postOpeningChunk(deps(), { tenantId, plan });
    expect(first).toMatchObject({ invoicesPosted: 1, creditsPosted: 1 });
    const inv = await prisma.invoice.findFirstOrThrow({
      where: { tenantId },
      include: { items: true },
    });
    expect(inv).toMatchObject({
      status: "OVERDUE",
      orderId: null,
      legacyDocumentId: `QUICKBOOKS:${run}:inv-1`,
    });
    expect(Number(inv.total)).toBe(123.45);
    expect(Number(inv.taxAmount)).toBe(0);
    expect(inv.items).toHaveLength(1);
    expect(inv.items[0]).toMatchObject({
      description: "Balance brought forward: Q-1",
      productId: null,
      trackedCategoryId: null,
    });
    const adv = await prisma.advancePayment.findFirstOrThrow({ where: { tenantId } });
    expect(Number(adv.balance)).toBe(20);
    expect(await prisma.auditLog.count({ where: { tenantId } })).toBe(1); // customer-credit.created

    const again = await postOpeningChunk(deps(), { tenantId, plan });
    expect(again).toMatchObject({ invoicesPosted: 0, creditsPosted: 0, itemsSkipped: 2 });
    expect(await prisma.invoice.count({ where: { tenantId } })).toBe(1);
    expect(await prisma.advancePayment.count({ where: { tenantId } })).toBe(1);
  });

  it("the unique index refuses a second invoice with the same marker", async () => {
    await expect(
      prisma.invoice.create({
        data: {
          tenantId,
          customerId,
          invoiceNumber: `dup-${run}`,
          subtotal: 1,
          total: 1,
          legacyDocumentId: `QUICKBOOKS:${run}:inv-1`,
        },
      }),
    ).rejects.toMatchObject({ code: "P2002" });
  });
});
