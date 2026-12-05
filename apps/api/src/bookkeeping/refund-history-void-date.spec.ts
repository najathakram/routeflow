/**
 * W-1503 H-2b (NEW-1): the Refund History report. A voided payment is not a refund: it is listed in its own "Voided
 * payments" section outside the refund total, dated by `voidDateOf` (`voidedAt ?? bouncedAt`, else `createdAt` for
 * rows voided before H-2 stamped the date). A bounced check is typed BOUNCED_CHECK and listed apart as a returned
 * check. Bootstrap copied from receivable-summary-credit.spec.ts. Fixtures are acme-style placeholders.
 */
import { Test, TestingModule } from "@nestjs/testing";
import { CommissionEngineService } from "../sales-agents/commission-engine.service";

const mockAnthropicCreate = jest.fn();
jest.mock("@anthropic-ai/sdk", () => ({
  __esModule: true,
  default: jest.fn(() => ({ messages: { create: mockAnthropicCreate } })),
}));
jest.mock("../invoices/invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({ getOrGenerate: jest.fn() })),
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

type Range = { gte?: Date; lt?: Date; lte?: Date };
const inRange = (v: unknown, r: Range | null) => {
  if (r === null) return v === null || v === undefined;
  if (!(v instanceof Date)) return false;
  const t = v.getTime();
  return (
    (r.gte === undefined || t >= r.gte.getTime()) &&
    (r.lt === undefined || t < r.lt.getTime()) &&
    (r.lte === undefined || t <= r.lte.getTime())
  );
};
/** A small evaluator for the where shapes this report uses: equality, date ranges, null, AND / OR. */
function matches(row: Record<string, any>, where: Record<string, any>): boolean {
  return Object.entries(where).every(([k, cond]) => {
    if (k === "OR") return (cond as any[]).some((w) => matches(row, w));
    if (k === "AND") return (cond as any[]).every((w) => matches(row, w));
    if (cond === null) return row[k] === null || row[k] === undefined;
    if (cond instanceof Date || typeof cond !== "object") return row[k] === cond;
    return inRange(row[k], cond as Range);
  });
}

describe("BookkeepingService.getRefundHistory: voids and bounces are not refunds (H-2b)", () => {
  let service: BookkeepingService;
  let prisma: ReturnType<typeof createMockPrisma>;
  let payments: any[];
  let notes: any[];

  beforeEach(async () => {
    prisma = createMockPrisma();
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        {
          provide: CommissionEngineService,
          useValue: { syncInvoiceCommissionSafe: jest.fn(), syncOrderInvoices: jest.fn() },
        },
        BookkeepingService,
        { provide: PrismaService, useValue: prisma },
        { provide: InvoicePdfService, useValue: { getOrGenerate: jest.fn() } },
        { provide: StorageService, useValue: {} },
        { provide: VendorBillsService, useValue: {} },
        { provide: PlatformConfigService, useValue: {} },
        {
          provide: SystemConfigService,
          useValue: {
            get: jest.fn().mockResolvedValue(null),
            getAll: jest.fn().mockResolvedValue({}),
          },
        },
      ],
    }).compile();
    service = module.get<BookkeepingService>(BookkeepingService);
    jest.spyOn(prisma, "getTenantId").mockReturnValue("test-tenant");
    prisma.tenantConfig.findUnique.mockResolvedValue(null); // UTC days
    payments = [];
    notes = [];
    prisma.invoicePayment.findMany.mockImplementation(async ({ where }: any) =>
      payments.filter((p) => matches(p, where)),
    );
    prisma.creditNote.findMany.mockImplementation(async ({ where }: any) =>
      notes.filter((n) => matches(n, where)),
    );
  });

  const invoice = { invoiceNumber: "INV-1", customer: { id: "cust-1", businessName: "Acme" } };
  const pay = (over: Record<string, unknown>) => ({
    id: "p-1",
    paymentNumber: "PAY-1",
    reference: null,
    method: "CASH",
    status: "VOID",
    amount: 1500,
    createdAt: new Date("2026-11-05T15:00:00Z"),
    voidedAt: null,
    bouncedAt: null,
    checkStatus: null,
    invoice,
    ...over,
  });
  const note = (over: Record<string, unknown>) => ({
    id: "cn-1",
    creditNoteNumber: "CN-1",
    status: "APPLIED",
    amount: 200,
    createdAt: new Date("2026-11-06T15:00:00Z"),
    customer: { id: "cust-1", businessName: "Acme" },
    ...over,
  });

  it("a voided $1,500 typo plus a $200 credit-note refund: refund total $200, voided section $1,500", async () => {
    payments.push(pay({ voidedAt: new Date("2026-11-05T16:00:00Z") }));
    notes.push(note({}));
    const r: any = await service.getRefundHistory("2026-11-01", "2026-11-30");
    // The web "Total Refunds" sums `data`: master lists the void there too and reads 1,700.
    expect(r.data.reduce((t: number, x: any) => t + x.amount, 0)).toBe(200);
    expect(r.refundTotal).toBe(200);
    expect(r.data.map((x: any) => [x.type, x.amount])).toEqual([["CREDIT_NOTE", 200]]);
    expect(r.voidedTotal).toBe(1500);
    expect(r.voidedPayments.map((x: any) => [x.type, x.amount])).toEqual([["VOID_PAYMENT", 1500]]);
  });

  it("a payment created 11-02 and voided 11-20 lands in the 11-20 period, not 11-02's", async () => {
    payments.push(
      pay({
        createdAt: new Date("2026-11-02T15:00:00Z"),
        voidedAt: new Date("2026-11-20T15:00:00Z"),
      }),
    );
    const early: any = await service.getRefundHistory("2026-11-01", "2026-11-10");
    expect(early.voidedPayments ?? early.data).toEqual([]);
    const late: any = await service.getRefundHistory("2026-11-15", "2026-11-25");
    expect(late.voidedPayments).toHaveLength(1);
    expect(late.voidedPayments[0].date).toEqual(new Date("2026-11-20T15:00:00Z"));
  });

  it("a bounced check is typed BOUNCED_CHECK, dated by bouncedAt, listed apart and outside the refund total", async () => {
    payments.push(
      pay({
        method: "CHECK",
        amount: 300,
        checkStatus: "BOUNCED",
        createdAt: new Date("2026-10-28T15:00:00Z"),
        bouncedAt: new Date("2026-11-12T15:00:00Z"),
      }),
    );
    const r: any = await service.getRefundHistory("2026-11-01", "2026-11-30");
    expect(r.refundTotal).toBe(0);
    expect(r.data).toEqual([]);
    expect(r.voidedPayments).toEqual([]);
    expect(r.returnedChecks.map((x: any) => [x.type, x.amount, x.date])).toEqual([
      ["BOUNCED_CHECK", 300, new Date("2026-11-12T15:00:00Z")],
    ]);
    expect(r.returnedTotal).toBe(300);
  });

  it("a row voided before H-2 (no voidedAt, no bouncedAt) keeps its createdAt date", async () => {
    payments.push(pay({ createdAt: new Date("2026-11-03T15:00:00Z") }));
    const r: any = await service.getRefundHistory("2026-11-01", "2026-11-30");
    expect(r.voidedPayments.map((x: any) => x.date)).toEqual([new Date("2026-11-03T15:00:00Z")]);
  });

  it("totals are rounded money (0.1 + 0.2 reads 0.3)", async () => {
    notes.push(
      note({ id: "a", amount: 0.1 }),
      note({ id: "b", creditNoteNumber: "CN-2", amount: 0.2 }),
    );
    const r: any = await service.getRefundHistory("2026-11-01", "2026-11-30");
    expect(r.refundTotal).toBe(0.3);
  });
});
