/**
 * W-2946: the paged reads (Transaction ledger, expense list) sorted on a day-level date alone, so rows of the same day had
 * no fixed order and a row could be on two pages or on none. 60 tied rows read 10 at a time make Postgres sort each page
 * with a different bound (top-N heapsort, then quicksort), and the rows just shown are rewritten between two reads, so a
 * read with no tie-breaker does not come out right by luck.
 *
 * DB lane only; throwaway `qa-w2946-*` tenants. Dummy data only.
 */

jest.mock("../invoices/invoice-pdf.service", () => ({ InvoicePdfService: jest.fn() }));
jest.mock("../vendor-bills/vendor-bills.service", () => ({ VendorBillsService: jest.fn() }));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));

import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { buildDbPaymentServices, createPaymentSeeder } from "../common/testing/payment-db-harness";

const ROWS = 60;
const LIMIT = 10;
const DAY = new Date("2026-03-10T00:00:00.000Z");

describeDb("W-2946 same-day rows are each on exactly one page", () => {
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let seed: ReturnType<typeof createPaymentSeeder>;

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();
    seed = createPaymentSeeder(prisma, "w2946", "ledger-page-order.db.spec.ts");
  });

  afterAll(async () => {
    const swallow = () => undefined;
    for (const tenantId of seed?.tenantIds ?? []) {
      const where = { where: { tenantId } };
      await prisma.expense.deleteMany(where).catch(swallow);
      await prisma.invoice.deleteMany(where).catch(swallow);
      await prisma.customer.deleteMany(where).catch(swallow);
      await prisma.user.deleteMany(where).catch(swallow);
      await prisma.tenant.delete({ where: { id: tenantId } }).catch(swallow);
    }
    await prisma?.$disconnect();
  });

  /** Reads every page in turn, rewriting the rows just shown before the next one; returns the ids in the order shown. */
  async function readAllPages(
    tenantId: string,
    read: (page: number) => Promise<{ data: { id: string }[]; meta: { total: number } }>,
    touch: (ids: string[]) => Promise<unknown>,
  ) {
    const shown: string[] = [];
    for (let page = 1; page <= Math.ceil(ROWS / LIMIT); page += 1) {
      const res = await tenantCtx.run(tenantId, () => read(page));
      expect(res.meta.total).toBe(ROWS);
      const ids = res.data.map((r) => r.id);
      shown.push(...ids);
      await touch(ids);
    }
    return shown;
  }

  it("Transaction ledger", async () => {
    const tenantId = await seed.tenant("ledger");
    const customerId = await seed.customer(tenantId);
    const all: string[] = [];
    for (let i = 0; i < ROWS; i += 1) all.push(await seed.invoice(tenantId, customerId, 10));
    await prisma.invoice.updateMany({
      where: { tenantId },
      data: { issueDate: DAY, createdAt: DAY },
    });
    const { bookkeeping } = buildDbPaymentServices(prisma);

    const shown = await readAllPages(
      tenantId,
      (page) => bookkeeping.findAll({ page, limit: LIMIT }),
      (ids) =>
        prisma.invoice.updateMany({ where: { tenantId, id: { in: ids } }, data: { notes: "x" } }),
    );

    expect([...shown].sort()).toEqual([...all].sort());
  });

  it("Expense list", async () => {
    const tenantId = await seed.tenant("expense");
    const all: string[] = [];
    for (let i = 0; i < ROWS; i += 1) {
      const e = await prisma.expense.create({
        data: { tenantId, amount: 10, date: DAY, createdAt: DAY },
      });
      all.push(e.id);
    }
    const { bookkeeping } = buildDbPaymentServices(prisma);

    const shown = await readAllPages(
      tenantId,
      (page) => bookkeeping.listExpenses({ page, limit: LIMIT }),
      (ids) =>
        prisma.expense.updateMany({ where: { tenantId, id: { in: ids } }, data: { notes: "x" } }),
    );

    expect([...shown].sort()).toEqual([...all].sort());
  });
});
