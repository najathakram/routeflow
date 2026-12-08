/**
 * IF-3c PR 23b, real Postgres: a credit note against an opening-balance invoice comes off net sales, but a freeform
 * credit (CreditNote.invoiceId NULL) always stays in. The invoice relation is nullable, so a bare `NOT (relation filter)`
 * would drop the freeform credit too (SQL three-valued logic); this pins the explicit NULL-proof predicate on the real
 * query. Tenant A holds the opening invoice, its credit and a freeform credit; tenant B holds only a freeform credit.
 *
 * Runs only under `npm run local:test:db` (RUN_DB_SPECS set, DATABASE_URL at a local Postgres). Both businesses are
 * throwaway `qa-if3c-credits-<run>-*` slugs approved by `assertTestTenant`; `afterAll` deletes what it created.
 */
import { randomUUID } from "crypto";
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { Pool } from "pg";
import { describeDb, requireLocalDatabaseUrl } from "./testing/db-spec";
import { fetchAccrualNetSales } from "./invoiced-sales";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);
const WINDOW = {
  gte: new Date("2026-10-01T00:00:00.000Z"),
  lte: new Date("2026-10-31T23:59:59.999Z"),
};

describeDb("IF-3c credit notes and opening invoices (real Postgres)", () => {
  let pool: Pool;
  let prisma: PrismaClient;
  const tenants: string[] = [];
  let a = "";
  let b = "";

  async function business(tag: string, openingInvoice: boolean, freeform: number) {
    const slug = assertTestTenant(
      `qa-if3c-credits-${RUN}-${tag}`,
      "invoiced-sales-opening-credits.db.spec.ts",
    );
    const tenantId = (await prisma.tenant.create({ data: { slug, name: slug } })).id;
    tenants.push(tenantId);
    const user = await prisma.user.create({
      data: { email: `${slug}@example.invalid`, username: slug, role: "CUSTOMER", tenantId },
    });
    const customerId = (
      await prisma.customer.create({
        data: { userId: user.id, businessName: "Acme", contactName: "Acme", tenantId } as any,
      })
    ).id;
    if (openingInvoice) {
      const inv = await prisma.invoice.create({
        data: {
          tenantId,
          customerId,
          invoiceNumber: `INV-OPEN-${RUN}-${tag}`,
          status: "SENT",
          issueDate: new Date("2026-10-05T00:00:00.000Z"),
          subtotal: 900,
          total: 900,
          legacyDocumentId: `CSV:acme-open-${RUN}-${tag}`,
        } as any,
      });
      await prisma.creditNote.create({
        data: {
          tenantId,
          customerId,
          invoiceId: inv.id,
          creditNoteNumber: `CN-OPEN-${RUN}-${tag}`,
          status: "ISSUED",
          amount: 500,
          createdAt: new Date("2026-10-10T15:00:00.000Z"),
        } as any,
      });
    }
    await prisma.creditNote.create({
      data: {
        tenantId,
        customerId,
        invoiceId: null,
        creditNoteNumber: `CN-FREE-${RUN}-${tag}`,
        status: "ISSUED",
        amount: freeform,
        createdAt: new Date("2026-10-11T15:00:00.000Z"),
      } as any,
    });
    return tenantId;
  }

  beforeAll(async () => {
    pool = new Pool({ connectionString: requireLocalDatabaseUrl() });
    prisma = new PrismaClient({ adapter: new PrismaPg(pool) });
    a = await business("a", true, 5);
    b = await business("b", false, 7);
  });

  afterAll(async () => {
    for (const t of tenants) {
      await prisma.creditNote.deleteMany({ where: { tenantId: t } });
      await prisma.invoice.deleteMany({ where: { tenantId: t } });
      await prisma.customer.deleteMany({ where: { tenantId: t } });
      await prisma.user.deleteMany({ where: { tenantId: t } });
      await prisma.tenant.deleteMany({ where: { id: t } });
    }
    await prisma.$disconnect();
    await pool.end();
  });

  it("business A: the opening invoice's credit leaves net sales, its freeform credit stays", async () => {
    const r = await fetchAccrualNetSales(prisma as any, a, WINDOW);
    expect(r.creditNotes).toBe(5);
  });

  it("business B: a freeform credit stays in net sales", async () => {
    const r = await fetchAccrualNetSales(prisma as any, b, WINDOW);
    expect(r.creditNotes).toBe(7);
  });
});
