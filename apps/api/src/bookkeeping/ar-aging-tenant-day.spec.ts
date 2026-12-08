/**
 * B331: AR aging buckets count the days past due on the TENANT's calendar day, the same day that decides
 * "overdue" at all (SA-488 `isOverdue`). Both aging reads (getFinanceDashboard's arAging and the AR aging
 * report, getArAgingInvoices) used to compute floor((now - dueDate) / 86400000): a UTC-instant count that
 * is one day too high for a tenant west of UTC in its evening (and one too low for an east-of-UTC tenant
 * in its early morning), which moved a balance across a bucket edge.
 *
 * Bootstrap copied from overdue-zone-2493.spec.ts.
 */
import { readFileSync } from "fs";
import { join } from "path";
import { Test, TestingModule } from "@nestjs/testing";
import { CommissionEngineService } from "../sales-agents/commission-engine.service";

jest.mock("@anthropic-ai/sdk", () => ({
  __esModule: true,
  default: jest.fn(() => ({ messages: { create: jest.fn() } })),
}));
jest.mock("../invoices/invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({
    getOrGenerate: jest.fn(),
  })),
}));
jest.mock("../vendor-bills/vendor-bills.service", () => ({
  VendorBillsService: jest.fn().mockImplementation(() => ({})),
}));

import { BookkeepingService } from "./bookkeeping.service";
import { InvoicePdfService } from "../invoices/invoice-pdf.service";
import { VendorBillsService } from "../vendor-bills/vendor-bills.service";
import { StorageService } from "../storage/storage.service";
import { SystemConfigService } from "../system-config/system-config.service";
import { PlatformConfigService } from "../platform-admin/platform-config.service";
import { PrismaService } from "../prisma/prisma.service";
import { createMockPrisma } from "../testing/prisma-mock";
import {
  customersFromFindMany,
  isReceivablesStatement,
  receivablesFromFindMany,
} from "../testing/receivables-raw-rows";

describe("B331: AR aging counts days past due on the tenant's calendar day", () => {
  let service: BookkeepingService;
  let prisma: ReturnType<typeof createMockPrisma>;

  beforeEach(async () => {
    prisma = createMockPrisma();
    // SA-1551 R2: the receivables reader's one statement answers from the seeded invoice.findMany fixtures
    prisma.$queryRaw.mockImplementation(receivablesFromFindMany(prisma) as any);
    prisma.customer.findMany.mockImplementation(customersFromFindMany(prisma) as any);
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        {
          provide: CommissionEngineService,
          useValue: {
            syncInvoiceCommissionSafe: jest.fn(),
            syncOrderInvoices: jest.fn(),
            syncInvoiceCommission: jest.fn(),
          },
        },
        BookkeepingService,
        { provide: PrismaService, useValue: prisma },
        { provide: InvoicePdfService, useValue: { getOrGenerate: jest.fn() } },
        { provide: StorageService, useValue: {} },
        { provide: VendorBillsService, useValue: {} },
        {
          provide: PlatformConfigService,
          useValue: {
            prepareAiCall: jest.fn(),
            requireAiTenant: jest.fn(),
            recordAiUsage: jest.fn(),
          },
        },
        {
          provide: SystemConfigService,
          useValue: {
            get: jest.fn().mockResolvedValue(null),
            set: jest.fn().mockResolvedValue(undefined),
            getAll: jest.fn().mockResolvedValue({}),
          },
        },
      ],
    }).compile();
    service = module.get(BookkeepingService);
    jest.spyOn(prisma, "getTenantId").mockReturnValue("t1");
    prisma.invoice.aggregate.mockResolvedValue({ _sum: { total: 0, taxAmount: 0 } });
    prisma.creditNote.aggregate.mockResolvedValue({ _sum: { amount: 0 } });
    prisma.return.aggregate.mockResolvedValue({ _sum: { refundAmount: 0 } });
    prisma.invoicePayment.aggregate.mockResolvedValue({ _sum: { amount: 0 } });
    prisma.$queryRaw.mockImplementation(
      receivablesFromFindMany(prisma, () => [{ count: 0 }]) as any,
    );
  });
  afterEach(() => jest.useRealTimers());

  const at = (iso: string) =>
    jest.useFakeTimers({
      now: new Date(iso),
      doNotFake: ["nextTick", "setImmediate", "queueMicrotask"],
    });
  const zone = (tz: string) => prisma.tenantConfig.findUnique.mockResolvedValue({ timezone: tz });
  const invoice = (dueIso: string) => ({
    id: "inv-1",
    invoiceNumber: "INV-1",
    customer: { id: "cust-1", businessName: "Acme" },
    customerId: "cust-1",
    total: 100,
    dueDate: new Date(dueIso),
    status: "SENT",
    issueDate: new Date("2026-10-01T00:00:00.000Z"),
    payments: [],
  });

  // Chicago is UTC-6 in November: 03:00Z on Nov 17 is 21:00 on Nov 16 locally, so the invoice due
  // Nov 1 is 15 tenant days late (bucket 1-15). The UTC-instant count is floor(16.125) = 16.
  const CHICAGO_NOW = "2026-11-17T03:00:00.000Z";

  it("getFinanceDashboard: 30 tenant days late lands in 1-30, not 31-60 (west of UTC, evening)", async () => {
    at(CHICAGO_NOW);
    zone("America/Chicago");
    // Oct 17 is 30 tenant days before Nov 16 (local); the UTC-instant count is floor(31.125) = 31.
    prisma.invoice.findMany.mockResolvedValue([invoice("2026-10-17T00:00:00.000Z")]);

    const { arAging } = await service.getFinanceDashboard();

    expect(arAging.days1_30).toBe(100);
    expect(arAging.days31_60).toBe(0);
    expect(arAging.overdue).toBe(100); // W-1492 PR-2: the server overdue figure the web shows as given
  });

  it("getArAgingInvoices: 15 tenant days late lands in days1_15, not days16_30 (interval 15)", async () => {
    at(CHICAGO_NOW);
    zone("America/Chicago");
    prisma.invoice.findMany.mockResolvedValue([invoice("2026-11-01T00:00:00.000Z")]);

    const result: any = await service.getArAgingInvoices(15);

    expect(result.buckets.days1_15.map((e: any) => e.id)).toEqual(["inv-1"]);
    expect(result.buckets.days16_30).toEqual([]);
  });

  it("getArAgingInvoices: the same invoice with the default 30-day interval stays in days1_30", async () => {
    at(CHICAGO_NOW);
    zone("America/Chicago");
    prisma.invoice.findMany.mockResolvedValue([invoice("2026-11-01T00:00:00.000Z")]);

    const result: any = await service.getArAgingInvoices();

    expect(result.buckets.days1_30.map((e: any) => e.id)).toEqual(["inv-1"]);
  });

  // SA-1551 R2 (T1): a delivered DRAFT is never aged and never in the total; it is its own line.
  it("SA-1164 D3c / SA-1551 T1: a delivered DRAFT with an old due date is never overdue and never in a bucket", async () => {
    at(CHICAGO_NOW);
    zone("America/Chicago");
    prisma.invoice.findMany.mockResolvedValue([
      {
        ...invoice("2026-08-01T00:00:00.000Z"),
        id: "inv-draft",
        status: "DRAFT",
        orderStatus: "DELIVERED",
      },
      invoice("2026-08-01T00:00:00.000Z"),
    ]);

    const result: any = await service.getArAgingInvoices();

    expect(result.buckets.current).toEqual([]);
    expect(
      Object.values(result.buckets)
        .flat()
        .map((e: any) => e.id),
    ).toEqual(["inv-1"]);
    expect(result.deliveredInvoices.map((e: any) => e.id)).toEqual(["inv-draft"]);
    expect(result.deliveredNotInvoiced).toBe(100);
    expect(result.totals.current).toBe(0);
    expect(result.totals.total).toBe(100);
  });

  // Tokyo is UTC+9: 20:00Z on Dec 1 is 05:00 on Dec 2 locally, so Nov 1 is 31 tenant days late
  // (second bucket). The UTC-instant count floors to 30 and kept it in the first bucket.
  it("getArAgingInvoices: 31 tenant days late is in the second bucket (east of UTC, early morning)", async () => {
    at("2026-12-01T20:00:00.000Z");
    zone("Asia/Tokyo");
    prisma.invoice.findMany.mockResolvedValue([invoice("2026-11-01T00:00:00.000Z")]);

    const result: any = await service.getArAgingInvoices();

    expect(result.buckets.days31_60.map((e: any) => e.id)).toEqual(["inv-1"]);
    expect(result.buckets.days1_30).toEqual([]);
  });

  it("getFinanceDashboard: 31 tenant days late is in 31-60 (east of UTC), not 1-30", async () => {
    // Tokyo 05:00 on Dec 17 (= Dec 16 20:00Z): Nov 16 is 31 tenant days late; the UTC count floors to 30.
    at("2026-12-16T20:00:00.000Z");
    zone("Asia/Tokyo");
    prisma.invoice.findMany.mockResolvedValue([invoice("2026-11-16T00:00:00.000Z")]);

    const { arAging } = await service.getFinanceDashboard();

    expect(arAging.days31_60).toBe(100);
    expect(arAging.days1_30).toBe(0);
  });

  it("getArAgingDetails: ageDays is the tenant-day count (15 in Chicago's evening, not 16)", async () => {
    at(CHICAGO_NOW);
    zone("America/Chicago");
    prisma.invoice.findMany.mockResolvedValue([invoice("2026-11-01T00:00:00.000Z")]);

    const result: any = await service.getArAgingDetails();

    expect(result.data.map((r: any) => r.ageDays)).toEqual([15]);
  });

  it("a UTC tenant is unchanged: the tenant day is the UTC day", async () => {
    at("2026-11-16T21:00:00.000Z");
    prisma.tenantConfig.findUnique.mockResolvedValue(null);
    prisma.invoice.findMany.mockResolvedValue([invoice("2026-11-01T00:00:00.000Z")]);

    const { arAging } = await service.getFinanceDashboard();

    expect(arAging.days1_30).toBe(100);
  });

  it("pin: the aging reads age through the one reader (tenant-day daysPastDue), no day maths of their own", () => {
    const src = readFileSync(join(__dirname, "bookkeeping.service.ts"), "utf8");
    // SA-1551 R2: the buckets come from readReceivables (daysLateOn on the tenant's day, in the reader's mapper)
    expect(src).not.toMatch(/\bconst daysPast\b/);
    expect(src.match(/\breadReceivables\(/g)?.length ?? 0).toBeGreaterThanOrEqual(6);
  });
});
