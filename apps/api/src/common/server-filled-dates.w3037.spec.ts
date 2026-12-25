/**
 * W-3037: a calendar day the SERVER fills in is the business's day, stored as its UTC-midnight stamp
 * (no zone: the UTC day). A date that came from the file, the paper or the request stays.
 */
import { Test } from "@nestjs/testing";
import { AuditService } from "../audit/audit.service";
import { CustomersService } from "../customers/customers.service";
import { BatchImportService } from "../import/batch-import.service";
import { DuplicateMatchService } from "../import/duplicate-match.service";
import { ExternalRefService } from "../import/external-ref.service";
import { ImportService } from "../import/import.service";
import { NumberingService } from "../import/numbering.service";
import { PurchaseOrderPdfService } from "../inventory/purchase-order-pdf.service";
import type { PoPdfSource } from "../inventory/purchase-order-pdf-model";
import { PrismaService } from "../prisma/prisma.service";
import { ProductsService } from "../products/products.service";
import { CommissionStatementsService } from "../sales-agents/commission-statements.service";
import { SellingRestrictionsService } from "../selling-restrictions/selling-restrictions.service";
import { createMockPrisma } from "../testing/prisma-mock";
import { VendorBillsService } from "../vendor-bills/vendor-bills.service";

jest.mock("@react-pdf/renderer", () => ({ renderToBuffer: jest.fn() }));

/** [name, zone, the clock, the business's day then] */
const CLOCKS = [
  ["8 PM Central", "America/Chicago", "2026-12-25T02:00:00.000Z", "2026-12-24"],
  ["9 AM Sydney", "Australia/Sydney", "2026-12-24T22:00:00.000Z", "2026-12-25"],
  ["no zone", null, "2026-12-25T02:00:00.000Z", "2026-12-25"],
] as const;

function setClock(now: string) {
  jest.useFakeTimers({
    now: new Date(now),
    doNotFake: [
      "nextTick",
      "queueMicrotask",
      "setImmediate",
      "clearImmediate",
      "setInterval",
      "clearInterval",
      "setTimeout",
      "clearTimeout",
    ],
  });
}

function mockPrisma(zone: string | null) {
  const prisma = createMockPrisma();
  prisma.tenantConfig.findUnique.mockResolvedValue({ timezone: zone });
  return prisma;
}

const stamp = (day: string) => new Date(`${day}T00:00:00.000Z`);

afterEach(() => jest.useRealTimers());

describe.each(CLOCKS)("W-3037 %s", (_name, zone, now, day) => {
  beforeEach(() => setClock(now));

  describe("expense import", () => {
    async function setup() {
      const prisma = mockPrisma(zone);
      const vendorBills = { create: jest.fn().mockResolvedValue({ id: "bill1" }) };
      const stored: Array<{ date: Date; referenceNumber: string | null }> = [];
      prisma.expenseCategory.create.mockImplementation(async ({ data }: any) => ({
        id: data.code,
      }));
      prisma.expense.create.mockImplementation(async ({ data }: any) => {
        stored.push(data);
        return { id: "exp", ...data };
      });
      prisma.expense.findMany.mockImplementation(async ({ where }: any) =>
        stored.filter((e) => e.date >= where.date.gte && e.date <= where.date.lte),
      );
      const moduleRef = await Test.createTestingModule({
        providers: [
          ImportService,
          { provide: PrismaService, useValue: prisma },
          { provide: VendorBillsService, useValue: vendorBills },
          { provide: CustomersService, useValue: {} },
          { provide: NumberingService, useValue: {} },
          { provide: ExternalRefService, useValue: {} },
          { provide: ProductsService, useValue: {} },
          { provide: AuditService, useValue: {} },
          { provide: SellingRestrictionsService, useValue: {} },
        ],
      }).compile();
      const service = moduleRef.get(ImportService);
      const run = (csv: string) => service.importExpenses(Buffer.from(csv), "u1");
      return { run, stored, vendorBills };
    }

    it("a row with no date gets the business's today, on the expense and its supplier bill", async () => {
      const { run, stored, vendorBills } = await setup();
      await run("Expense Category,Total\nInventory Purchase,10.00\n");
      expect(stored[0].date).toEqual(stamp(day));
      expect(vendorBills.create.mock.calls[0][0].billDate).toBe(stamp(day).toISOString());
    });

    it("a date in the file stays", async () => {
      const { run, stored } = await setup();
      await run("Expense Category,Expense Date,Total\nFuel,2026-01-05,10.00\n");
      expect(stored[0].date).toEqual(stamp("2026-01-05"));
    });
  });

  describe("scanned supplier bill", () => {
    async function setup(invoiceDate: string | null) {
      const prisma = mockPrisma(zone);
      const vendorBills = {
        scanInvoice: jest.fn().mockResolvedValue({ invoiceDate, total: 10, items: [] }),
        create: jest.fn().mockResolvedValue({ id: "bill1" }),
        receive: jest.fn(),
      };
      const dupMatch = { findVendorBillDuplicate: jest.fn().mockResolvedValue(null) };
      const moduleRef = await Test.createTestingModule({
        providers: [
          BatchImportService,
          { provide: PrismaService, useValue: prisma },
          { provide: VendorBillsService, useValue: vendorBills },
          { provide: DuplicateMatchService, useValue: dupMatch },
        ],
      }).compile();
      prisma.importBatch.findFirst.mockResolvedValue({ id: "b1" });
      prisma.importBatch.update.mockResolvedValue({ status: "POSTED" });
      prisma.importQueueItem.create.mockResolvedValue({ id: "i1" });
      prisma.importQueueItem.groupBy.mockResolvedValue([]);
      prisma.importQueueItem.findMany.mockResolvedValue([
        { id: "i1", total: 10, extractedPayload: { invoiceDate, items: [] } },
      ]);
      prisma.supplier.findMany.mockResolvedValue([]);
      return { service: moduleRef.get(BatchImportService), vendorBills, dupMatch };
    }

    it("no date on the paper: the duplicate match and the bill use the business's today", async () => {
      const { service, vendorBills, dupMatch } = await setup(null);
      await service.scanAndRecord("b1", [{ buffer: Buffer.from("x"), mimeType: "image/png" }]);
      expect(dupMatch.findVendorBillDuplicate.mock.calls[0][0].issueDate).toEqual(stamp(day));
      await service.postBatch("b1");
      expect(vendorBills.create.mock.calls[0][0].billDate).toEqual(stamp(day));
    });

    it("a date on the paper stays", async () => {
      const { service, vendorBills, dupMatch } = await setup("2026-01-05");
      await service.scanAndRecord("b1", [{ buffer: Buffer.from("x"), mimeType: "image/png" }]);
      expect(dupMatch.findVendorBillDuplicate.mock.calls[0][0].issueDate).toEqual(
        stamp("2026-01-05"),
      );
      await service.postBatch("b1");
      expect(vendorBills.create.mock.calls[0][0].billDate).toEqual(stamp("2026-01-05"));
    });
  });

  describe("commission payout", () => {
    async function expenseDate(paidAt?: string) {
      const prisma = mockPrisma(zone);
      const tx = {
        commissionStatement: {
          findUnique: jest.fn().mockResolvedValue({
            status: "APPROVED",
            totalAmount: 100,
            agent: { name: "Jordan" },
          }),
          update: jest.fn(),
        },
        commissionPayout: { findMany: jest.fn().mockResolvedValue([]), create: jest.fn() },
        expenseCategory: { findFirst: jest.fn().mockResolvedValue({ id: "cat" }) },
        expense: { create: jest.fn().mockResolvedValue({ id: "exp" }) },
        $executeRaw: jest.fn(),
        $queryRaw: jest.fn(),
      };
      (prisma.tenantTransaction as jest.Mock).mockImplementation((fn: any) => fn(tx));
      const moduleRef = await Test.createTestingModule({
        providers: [CommissionStatementsService, { provide: PrismaService, useValue: prisma }],
      }).compile();
      await moduleRef
        .get(CommissionStatementsService)
        .recordPayout("s1", { amount: 10, method: "ACH" as any, paidAt });
      return tx.expense.create.mock.calls[0][0].data.date;
    }

    it("no paidAt: the expense is dated the business's today", async () => {
      expect(await expenseDate()).toEqual(stamp(day));
    });

    it("a sent paidAt stays", async () => {
      expect(await expenseDate("2026-01-05")).toEqual(stamp("2026-01-05"));
    });
  });

  describe("printed purchase order", () => {
    it("Date is createdAt's day in the business's zone; the expected day is untouched", async () => {
      const { renderToBuffer } = jest.requireMock("@react-pdf/renderer");
      renderToBuffer.mockClear();
      const service = new PurchaseOrderPdfService(mockPrisma(zone) as any, {} as any, {} as any);
      const po: PoPdfSource = {
        poNumber: "PO-1",
        createdAt: new Date(now),
        expectedDate: "2027-01-05T00:00:00.000Z",
        notes: null,
        totalAmount: 0,
        supplier: null,
        items: [],
      };
      await service.render(po, null, new Date());
      const label = (d: string) =>
        stamp(d).toLocaleDateString("en-US", {
          timeZone: "UTC",
          month: "short",
          day: "numeric",
          year: "numeric",
        });
      expect(renderToBuffer.mock.calls[0][0].props.model).toMatchObject({
        dateLabel: label(day),
        expectedLabel: "Jan 5, 2027",
      });
    });
  });
});

describe("W-3037 a second import of the same undated file", () => {
  it("5 PM then 8 PM Central (UTC day changes, business day does not): skipped as a duplicate", async () => {
    setClock("2026-12-24T23:00:00.000Z");
    const prisma = mockPrisma("America/Chicago");
    const stored: Array<{ date: Date }> = [];
    prisma.expenseCategory.create.mockImplementation(async ({ data }: any) => ({ id: data.code }));
    prisma.expense.create.mockImplementation(async ({ data }: any) => {
      stored.push(data);
      return { id: "exp", ...data };
    });
    prisma.expense.findMany.mockImplementation(async ({ where }: any) =>
      stored.filter((e) => e.date >= where.date.gte && e.date <= where.date.lte),
    );
    const service = new ImportService(
      prisma as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );
    const csv = Buffer.from("Expense Category,Total\nFuel,10.00\n");
    await service.importExpenses(csv, "u1");
    jest.setSystemTime(new Date("2026-12-25T02:00:00.000Z"));
    expect(await service.importExpenses(csv, "u1")).toMatchObject({ imported: 0, skipped: 1 });
  });
});
