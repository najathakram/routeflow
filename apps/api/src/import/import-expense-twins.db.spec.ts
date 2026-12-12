/**
 * W-2015 — real Postgres. The expenses CSV import keeps two real expenses that only look alike:
 * history is consumed on match (one expense absorbs at most one row), this run's own rows are never
 * history (NULL batch ids = manual expenses still are), and two different non-empty references are
 * different expenses. Throwaway `qa-*` tenant (assertTestTenant); runs on the DB lane.
 */
import { Test, TestingModule } from "@nestjs/testing";
import { randomUUID } from "crypto";
import { ImportService } from "./import.service";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { VendorBillsService } from "../vendor-bills/vendor-bills.service";
import { CustomersService } from "../customers/customers.service";
import { NumberingService } from "./numbering.service";
import { ExternalRefService } from "./external-ref.service";
import { ProductsService } from "../products/products.service";
import { SellingRestrictionsService } from "../selling-restrictions/selling-restrictions.service";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);
let seq = 0;

describeDb("W-2015 expense import keeps lookalike expenses (real Postgres)", () => {
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let importService: ImportService;
  let billCreate: jest.Mock;
  const tenantIds: string[] = [];

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();
    billCreate = jest.fn();
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ImportService,
        NumberingService,
        ExternalRefService,
        { provide: PrismaService, useValue: prisma },
        { provide: VendorBillsService, useValue: { create: billCreate, receive: jest.fn() } },
        {
          provide: CustomersService,
          useValue: {
            assertCustomerCapNotExceeded: jest.fn().mockResolvedValue(undefined),
            maybeStartCustomerGrace: jest.fn().mockResolvedValue(undefined),
          },
        },
        { provide: ProductsService, useValue: {} },
        { provide: SellingRestrictionsService, useValue: {} },
      ],
    }).compile();
    importService = module.get(ImportService);
  });

  beforeEach(() => {
    billCreate.mockReset();
    billCreate.mockImplementation(async () => ({ id: `bill-${randomUUID()}` }));
  });

  afterAll(async () => {
    for (const tenantId of tenantIds) {
      await prisma.expense.deleteMany({ where: { tenantId } }).catch(() => {});
      await prisma.supplier.deleteMany({ where: { tenantId } }).catch(() => {});
      await prisma.expenseCategory.deleteMany({ where: { tenantId } }).catch(() => {});
      await prisma.user.deleteMany({ where: { tenantId } }).catch(() => {});
      await prisma.tenant.delete({ where: { id: tenantId } }).catch(() => {});
    }
    await prisma?.$disconnect();
  });

  async function seed(label: string) {
    seq += 1;
    const slug = assertTestTenant(
      `qa-w2015-${RUN}-${seq}-${label}`,
      "import-expense-twins.db.spec.ts",
    );
    const tenant = await prisma.tenant.create({ data: { slug, name: `qa ${slug}` } });
    tenantIds.push(tenant.id);
    const idBase = `${tenant.id}-actor`.replace(/[^a-z0-9]+/gi, "_");
    const user = await prisma.user.create({
      data: {
        email: `${idBase}@example.invalid`,
        username: idBase,
        role: "OPERATOR",
        tenantId: tenant.id,
      } as any,
    });
    return { tenantId: tenant.id, userId: user.id };
  }

  const run = (t: { tenantId: string; userId: string }, csv: string) =>
    tenantCtx.run(t.tenantId, () => importService.importExpenses(Buffer.from(csv), t.userId));
  const count = (tenantId: string) =>
    prisma.expense.count({ where: { tenantId, deletedAt: null } });

  const HEAD = "Expense Category,Expense Date,Total,Vendor Name,Reference#\n";
  const row = (ref = "") => `Fuel,2026-01-05,50.00,Acme Fuel,${ref}\n`;

  it("two identical rows in one file are both kept; a re-upload adds nothing", async () => {
    const t = await seed("twins");
    const csv = HEAD + row() + row();
    const first = await run(t, csv);
    expect([first.imported, first.skipped]).toEqual([2, 0]);
    const again = await run(t, csv);
    expect([again.imported, again.skipped]).toEqual([0, 2]);
    expect(await count(t.tenantId)).toBe(2);
  }, 30_000);

  it("history holding one of the two twins: 1 imported, 1 skipped", async () => {
    const t = await seed("half");
    await run(t, HEAD + row());
    const r = await run(t, HEAD + row() + row());
    expect([r.imported, r.skipped]).toEqual([1, 1]);
  }, 30_000);

  it("different references across files are both kept; the same reference is skipped", async () => {
    const t = await seed("refs");
    await run(t, HEAD + row("R1"));
    const other = await run(t, HEAD + row("R2"));
    expect([other.imported, other.skipped]).toEqual([1, 0]);
    const same = await run(t, HEAD + row("R1"));
    expect([same.imported, same.skipped]).toEqual([0, 1]);
  }, 30_000);

  it("a manual expense (NULL batch id) that matches still skips exactly one row", async () => {
    const t = await seed("manual");
    await run(t, HEAD + row());
    await prisma.expense.updateMany({
      where: { tenantId: t.tenantId },
      data: { importBatchId: null },
    });
    const r = await run(t, HEAD + row() + row());
    expect([r.imported, r.skipped]).toEqual([1, 1]);
  }, 30_000);

  it("a soft-deleted expense is still ignored", async () => {
    const t = await seed("deleted");
    await run(t, HEAD + row());
    await prisma.expense.updateMany({
      where: { tenantId: t.tenantId },
      data: { deletedAt: new Date() },
    });
    const r = await run(t, HEAD + row());
    expect([r.imported, r.skipped]).toEqual([1, 0]);
  }, 30_000);

  it("two inventory-purchase twins make two expenses and two bills", async () => {
    const t = await seed("inv");
    const csv =
      "Expense Category,Expense Date,Total,Vendor Name\n" +
      "Inventory Purchase,2026-01-05,50.00,Acme Supply\nInventory Purchase,2026-01-05,50.00,Acme Supply\n";
    const r = await run(t, csv);
    expect([r.imported, r.skipped]).toEqual([2, 0]);
    expect(billCreate).toHaveBeenCalledTimes(2);
    expect(await count(t.tenantId)).toBe(2);
  }, 30_000);
});
