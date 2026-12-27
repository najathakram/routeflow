/**
 * W-2953: the expense list's total is the whole filter's, not the page's. DB lane only; throwaway
 * `qa-w2953-*` tenants. Dummy data only.
 */

jest.mock("../invoices/invoice-pdf.service", () => ({ InvoicePdfService: jest.fn() }));
jest.mock("../vendor-bills/vendor-bills.service", () => ({ VendorBillsService: jest.fn() }));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));

import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { buildDbPaymentServices, createPaymentSeeder } from "../common/testing/payment-db-harness";

const DATE = new Date("2026-03-10T00:00:00.000Z");

describeDb("W-2953 expense list total covers every page", () => {
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let seed: ReturnType<typeof createPaymentSeeder>;
  let tenantId: string;
  let categoryId: string;

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();
    seed = createPaymentSeeder(prisma, "w2953", "expense-list-total.db.spec.ts");
    tenantId = await seed.tenant("list");
    const other = await seed.tenant("other");
    const category = (name: string) =>
      prisma.expenseCategory.create({ data: { tenantId, name, code: name.toUpperCase() } });
    categoryId = (await category("Fuel")).id;
    const office = (await category("Office")).id;
    // 27 rows of 10.00: 12 in Fuel (one of them voided), 15 in Office. Plus a deleted row.
    const row = (i: number) => ({
      tenantId,
      categoryId: i < 12 ? categoryId : office,
      amount: 10,
      date: DATE,
      status: i === 0 ? ("VOID" as const) : ("PENDING" as const),
    });
    await prisma.expense.createMany({ data: Array.from({ length: 27 }, (_, i) => row(i)) });
    await prisma.expense.create({ data: { ...row(1), amount: 500, deletedAt: DATE } });
    await prisma.expense.create({ data: { tenantId: other, amount: 999, date: DATE } });
  });

  it("W-2958: keeps uncategorized expenses when Inventory Purchase exists", async () => {
    const id = await seed.tenant("uncat");
    const code = (name: string, c: string) =>
      prisma.expenseCategory.create({ data: { tenantId: id, name, code: c } });
    const row = (amount: number, category?: string) => ({
      tenantId: id,
      categoryId: category,
      amount,
      date: DATE,
    });
    await prisma.expense.createMany({
      data: [
        row(100, (await code("Fuel", "FUEL")).id),
        row(50),
        row(30, (await code("Inventory Purchase", "INVENTORY_PURCHASE")).id),
      ],
    });
    const { data, meta } = await tenantCtx.run(id, () =>
      buildDbPaymentServices(prisma).bookkeeping.listExpenses({}),
    );
    expect(meta).toMatchObject({ total: 2, totalAmount: 150 });
    expect(data.map((e) => Number(e.amount)).sort((a, b) => a - b)).toEqual([50, 100]);
  });

  afterAll(async () => {
    const swallow = () => undefined;
    for (const id of seed?.tenantIds ?? []) {
      const where = { where: { tenantId: id } };
      await prisma.expense.deleteMany(where).catch(swallow);
      await prisma.expenseCategory.deleteMany(where).catch(swallow);
      await prisma.tenant.delete({ where: { id } }).catch(swallow);
    }
    await prisma?.$disconnect();
  });

  const read = (query: { page: number; categoryId?: string; from?: string }) =>
    tenantCtx.run(tenantId, () =>
      buildDbPaymentServices(prisma).bookkeeping.listExpenses({ limit: 25, ...query }),
    );

  it.each([1, 2])("unfiltered, page %i", async (page) => {
    const { meta } = await read({ page });
    expect(meta).toMatchObject({ total: 27, totalAmount: 270 });
  });

  it.each([1, 2])("filtered by category, page %i", async (page) => {
    const { meta } = await read({ page, categoryId });
    expect(meta).toMatchObject({ total: 12, totalAmount: 120 });
  });

  it("a filter that matches nothing totals zero", async () => {
    const { meta } = await read({ page: 1, from: "2027-01-01" });
    expect(meta).toMatchObject({ total: 0, totalAmount: 0 });
  });
});
