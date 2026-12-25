import { Test, TestingModule } from "@nestjs/testing";
import { TEST_RECORDER } from "../common/testing/test-recorder";
import { CommissionEngineService } from "../sales-agents/commission-engine.service";
import { BadRequestException, NotFoundException } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { ACCRUAL_REVENUE_STATUSES } from "../common/invoiced-sales";

const mockAnthropicCreate = jest.fn();
jest.mock("@anthropic-ai/sdk", () => ({
  __esModule: true,
  default: jest.fn(() => ({ messages: { create: mockAnthropicCreate } })),
}));

// Mock invoice-pdf.service.ts to avoid loading @react-pdf/renderer (ESM-only)
jest.mock("../invoices/invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({
    getOrGenerate: jest.fn(),
  })),
}));

// Mock VendorBillsService to prevent deep dependency chain
jest.mock("../vendor-bills/vendor-bills.service", () => ({
  VendorBillsService: jest.fn().mockImplementation(() => ({})),
}));

// SA-827: the display-unit helpers are mocked so the wiring (resolve outside the tx, write inside it, DRAFT only) is observable.
jest.mock("../invoices/invoice-display-unit", () => ({
  resolveIssueDisplayUnits: jest.fn(),
  writeIssueDisplayUnits: jest.fn().mockResolvedValue(undefined),
  writeIssueBaseLabels: jest.fn().mockResolvedValue(undefined),
  loadDraftBaseLabels: jest.fn(),
}));

import { BookkeepingService } from "./bookkeeping.service";
import {
  loadDraftBaseLabels,
  resolveIssueDisplayUnits,
  writeIssueBaseLabels,
  writeIssueDisplayUnits,
} from "../invoices/invoice-display-unit";
import { InvoicePdfService } from "../invoices/invoice-pdf.service";
import { VendorBillsService } from "../vendor-bills/vendor-bills.service";
import { StorageService } from "../storage/storage.service";
import { SystemConfigService } from "../system-config/system-config.service";
import { PlatformConfigService } from "../platform-admin/platform-config.service";
import { AI_TASKS, type AiTask } from "../platform-admin/ai-models";
import { PrismaService } from "../prisma/prisma.service";
import { createMockPrisma } from "../testing/prisma-mock";
import {
  customersFromFindMany,
  isReceivablesStatement,
  receivablesFromFindMany,
} from "../testing/receivables-raw-rows";
import { API_ERROR_CODES } from "../common/api-error-codes";
import * as invoiceStatus from "../invoices/invoice-status";
import { tenantTimeZone } from "../common/tenant-time-zone";

const MOCK_TXN = {
  id: "txn-1",
  customerId: "cust-1",
  orderId: "ord-1",
  status: "UNPAID" as const,
  totalOwed: 100,
  totalPaid: 0,
  dueDate: new Date(),
  paidAt: null,
  notes: null,
  pdfUrl: null,
  createdAt: new Date(),
  updatedAt: new Date(),
};

// Invoice row matching what BookkeepingService.findAll / findOne expect back
// from Prisma (the service maps invoices into the transaction-shaped response).
const MOCK_INVOICE = {
  id: "txn-1",
  customerId: "cust-1",
  invoiceNumber: "INV-0001",
  status: "SENT" as const,
  issueDate: new Date(),
  total: 100,
  customer: { id: "cust-1", businessName: "Acme" },
  order: { id: "ord-1", orderNumber: "ORD-0001", status: "DELIVERED" },
  payments: [],
};

describe("BookkeepingService", () => {
  let service: BookkeepingService;
  let prisma: ReturnType<typeof createMockPrisma>;
  let invoiceService: { getOrGenerate: jest.Mock };
  let recordAiUsage: jest.Mock;

  beforeEach(async () => {
    prisma = createMockPrisma();
    // SA-1551 R2: the receivables reader's one statement answers from the seeded invoice.findMany fixtures
    prisma.$queryRaw.mockImplementation(receivablesFromFindMany(prisma) as any);
    prisma.customer.findMany.mockImplementation(customersFromFindMany(prisma) as any);
    invoiceService = { getOrGenerate: jest.fn() };
    recordAiUsage = jest.fn();
    mockAnthropicCreate.mockReset();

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
        { provide: InvoicePdfService, useValue: invoiceService },
        {
          provide: StorageService,
          useValue: {
            upload: jest.fn().mockResolvedValue("https://example.com/file"),
            getSignedUrl: jest.fn().mockResolvedValue("https://example.com/signed"),
            download: jest.fn().mockResolvedValue(Buffer.from("receipt-bytes")),
            delete: jest.fn().mockResolvedValue(undefined),
          },
        },
        {
          provide: VendorBillsService,
          useValue: {
            createFromExpense: jest.fn().mockResolvedValue(undefined),
          },
        },
        {
          provide: PlatformConfigService,
          useValue: {
            requireAiTenant: jest.fn(),
            prepareAiCall: jest.fn(async (task: AiTask) => ({
              key: "test-key",
              source: "routeflow",
              model: AI_TASKS[task].fallback,
              tenantId: "test-tenant",
            })),
            recordAiUsage,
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

    service = module.get<BookkeepingService>(BookkeepingService);
  });

  // ─── findAll ──────────────────────────────────────────────────────────────

  describe("findAll", () => {
    it("should return paginated transactions", async () => {
      prisma.invoice.findMany.mockResolvedValue([MOCK_INVOICE]);
      prisma.invoice.count.mockResolvedValue(1);

      const result = await service.findAll({ page: 1, limit: 20 });

      expect(result.data).toHaveLength(1);
      expect(result.meta.total).toBe(1);
    });

    it("should filter by status", async () => {
      prisma.invoice.findMany.mockResolvedValue([]);
      prisma.invoice.count.mockResolvedValue(0);

      await service.findAll({ status: "UNPAID" as any, page: 1, limit: 20 });

      // UNPAID maps to { in: [SENT, VIEWED, OVERDUE] } on the invoice.status column
      expect(prisma.invoice.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            status: expect.objectContaining({ in: expect.any(Array) }),
          }),
        }),
      );
    });

    it("should filter by customerId", async () => {
      prisma.invoice.findMany.mockResolvedValue([]);
      prisma.invoice.count.mockResolvedValue(0);

      await service.findAll({ customerId: "cust-1", page: 1, limit: 20 });

      expect(prisma.invoice.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ customerId: "cust-1" }),
        }),
      );
    });

    it("should filter by date range", async () => {
      prisma.invoice.findMany.mockResolvedValue([]);
      prisma.invoice.count.mockResolvedValue(0);

      await service.findAll({
        dateFrom: "2025-01-01",
        dateTo: "2025-12-31",
        page: 1,
        limit: 20,
      });

      expect(prisma.invoice.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            // SA-906: a calendar column is filtered by day stamps; the whole last day is in (lt = next day's stamp)
            issueDate: {
              gte: new Date("2025-01-01T00:00:00.000Z"),
              lt: new Date("2026-01-01T00:00:00.000Z"),
            },
          }),
        }),
      );
    });
  });

  // ─── findOne ──────────────────────────────────────────────────────────────

  describe("findOne", () => {
    it("should return a transaction with customer and items", async () => {
      prisma.invoice.findUnique.mockResolvedValue(MOCK_INVOICE);
      const result = await service.findOne("txn-1");
      expect(result.id).toBe("txn-1");
      expect(result.customer).toEqual(MOCK_INVOICE.customer);
    });

    it("REG-B421: totalPaid is cash-only; creditApplied/advanceApplied surface the rest", async () => {
      prisma.invoice.findUnique.mockResolvedValue({
        ...MOCK_INVOICE,
        total: 870,
        payments: [
          { amount: 232, status: "PAID", method: "CASH" },
          { amount: 638, status: "PAID", method: "CREDIT_NOTE" },
        ],
      });

      const result: any = await service.findOne("txn-1");

      expect(result.totalPaid).toBe(232);
      expect(result.creditApplied).toBe(638);
      expect(result.advanceApplied).toBe(0);
    });

    it("UX guide B13: findOne and the list carry the invoice's own number, and keep `order` for old callers", async () => {
      prisma.invoice.findUnique.mockResolvedValue(MOCK_INVOICE);
      const one: any = await service.findOne("txn-1");
      expect(one.invoiceNumber).toBe("INV-0001");
      expect(one.order).toEqual(MOCK_INVOICE.order);

      prisma.invoice.findMany.mockResolvedValue([MOCK_INVOICE]);
      prisma.invoice.count.mockResolvedValue(1);
      const list: any = await service.findAll({ page: 1, limit: 20 });
      expect(list.data[0].invoiceNumber).toBe("INV-0001");
      expect(list.data[0].order).toEqual(MOCK_INVOICE.order);
    });

    it("should throw NotFoundException when transaction does not exist", async () => {
      prisma.invoice.findUnique.mockResolvedValue(null);
      await expect(service.findOne("nonexistent")).rejects.toThrow(NotFoundException);
    });
  });

  // ─── recordPayment ────────────────────────────────────────────────────────

  describe("recordPayment — B812: alreadyPaid/remaining/totalPaid are rounded, so a fully-paid invoice actually flips to PAID", () => {
    // 0.70 + 0.10 === 0.7999999999999999 in plain JS float addition — an
    // $0.80 invoice with a $0.70 payment already on it never reached PAID
    // when this $0.10 payment landed, and (B812) every payment after that
    // was refused as "exceeds remaining balance" off a near-zero float
    // residual instead of the correct "already fully paid".
    function mockInvoice(existingPayments: Array<{ amount: number }>) {
      const update = jest.fn().mockResolvedValue({ id: "inv-b812" });
      const create = jest.fn();
      prisma.tenantTransaction.mockImplementation(async (fn: any) =>
        fn({
          $executeRaw: jest.fn(), // SA-404f F1: lockInvoicesForPayment
          invoice: {
            findMany: jest.fn(async () => []),
            findUnique: jest
              .fn()
              .mockResolvedValue({ id: "inv-b812", total: 0.8, payments: existingPayments }),
            update,
          },
          invoicePayment: {
            create: create.mockResolvedValue({ id: "pay-x" }),
            findMany: jest.fn(async () => []),
          },
          auditLog: { create: jest.fn() },
        }),
      );
      return { update, create };
    }

    it("REG-B812: a $0.10 payment on a $0.70-already-paid $0.80 invoice flips status to PAID, not PARTIAL", async () => {
      const { update } = mockInvoice([{ amount: 0.7 }]);

      await service.recordPayment(
        "inv-b812",
        { amount: 0.1, method: "CASH" as any },
        TEST_RECORDER,
      );

      expect(update).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ status: "PAID" }) }),
      );
    });

    it("REG-B812: a further payment on that now-fully-paid invoice is refused as already paid, not as an overpayment", async () => {
      mockInvoice([{ amount: 0.7 }, { amount: 0.1 }]);

      await expect(
        service.recordPayment("inv-b812", { amount: 0.01, method: "CASH" as any }, TEST_RECORDER),
      ).rejects.toThrow("Transaction is already fully paid");
    });
  });

  describe("recordPayment — W-1446 (SA-1326): the ledger writer refuses a DRAFT, like every payment writer (B1396)", () => {
    // SA-1326 retires SA-827 / SA-1029's "a DRAFT paid through the ledger becomes issued": a payment never issues a DRAFT.
    function arm(
      locked: { status: string; total?: number; payments?: any[]; dueDate?: Date | null },
      pre = locked.status,
    ) {
      (resolveIssueDisplayUnits as jest.Mock).mockReset();
      (loadDraftBaseLabels as jest.Mock).mockReset();
      (writeIssueDisplayUnits as jest.Mock).mockClear();
      (writeIssueBaseLabels as jest.Mock).mockClear();
      // a stale row: the page (and any pre-read) saw `pre`; the row read under the lock is `locked`
      prisma.invoice.findUnique.mockResolvedValue({ status: pre, tenantId: "tenant-acme-1" });
      const update = jest.fn(async ({ data }: any) => ({
        id: "inv-1446",
        status: data.status,
        total: locked.total ?? 100,
        payments: [],
      }));
      const create = jest.fn().mockResolvedValue({ id: "pay-1446" });
      const tx = {
        $executeRaw: jest.fn(),
        invoice: {
          findMany: jest.fn(async () => []),
          findUnique: jest.fn().mockResolvedValue({
            id: "inv-1446",
            tenantId: "tenant-acme-1",
            status: locked.status,
            total: locked.total ?? 100,
            dueDate: locked.dueDate ?? null,
            paidAt: null,
            payments: locked.payments ?? [],
          }),
          update,
        },
        invoicePayment: { create, findMany: jest.fn(async () => []) },
      };
      prisma.tenantTransaction.mockImplementation(async (fn: any) => fn(tx));
      return { tx, update, create };
    }
    const notPayable = (reason: string) =>
      expect.objectContaining({
        response: expect.objectContaining({ code: API_ERROR_CODES.INVOICE_NOT_PAYABLE, reason }),
      });

    it("1: a DRAFT with a ledger payment of the full total is a coded 400 INVOICE_NOT_PAYABLE (DRAFT), nothing written [master: PAID, 1 row, paidAt set]", async () => {
      const { update, create } = arm({ status: "DRAFT" });
      const err = await service
        .recordPayment("inv-1446", { amount: 100, method: "CASH" as any }, TEST_RECORDER)
        .catch((e) => e);
      expect(err).toBeInstanceOf(BadRequestException);
      expect(err).toEqual(notPayable("DRAFT"));
      expect(create).not.toHaveBeenCalled(); // 0 payment rows
      expect(update).not.toHaveBeenCalled(); // status stays DRAFT, paidAt stays null
    });

    it("2: the stale row (SENT on the page, back to DRAFT by an order edit's revert) is refused on the LOCKED row [master: PAID]", async () => {
      const { update, create } = arm({ status: "DRAFT" }, "SENT");
      await expect(
        service.recordPayment("inv-1446", { amount: 100, method: "CASH" as any }, TEST_RECORDER),
      ).rejects.toEqual(notPayable("DRAFT"));
      expect(create).not.toHaveBeenCalled();
      expect(update).not.toHaveBeenCalled();
    });

    it("3: a partial ledger payment on a DRAFT is refused too [master: PARTIAL]", async () => {
      const { update, create } = arm({ status: "DRAFT" });
      await expect(
        service.recordPayment("inv-1446", { amount: 40, method: "CASH" as any }, TEST_RECORDER),
      ).rejects.toEqual(notPayable("DRAFT"));
      expect(create).not.toHaveBeenCalled();
      expect(update).not.toHaveBeenCalled();
    });

    it.each(["VOID", "WRITTEN_OFF"])(
      "4: a %s invoice is still refused, now with the code and its reason [master: a plain 400 with no code]",
      async (status) => {
        const { create } = arm({ status });
        await expect(
          service.recordPayment("inv-1446", { amount: 10, method: "CASH" as any }, TEST_RECORDER),
        ).rejects.toEqual(notPayable(status));
        expect(create).not.toHaveBeenCalled();
      },
    );

    it("6: an OVERDUE invoice with a partial ledger payment is PARTIAL through the shared status rule (statusFromPayments)", async () => {
      const due = new Date("2026-01-01T00:00:00.000Z");
      const { update } = arm({ status: "OVERDUE", total: 100, dueDate: due });
      const shared = jest.spyOn(invoiceStatus, "statusFromPayments");
      await service.recordPayment("inv-1446", { amount: 40, method: "CASH" as any }, TEST_RECORDER);
      // the tenant's own zone (this mock tenant has none configured, so the shared fallback, UTC)
      expect(shared).toHaveBeenCalledWith(
        40,
        100,
        due,
        "OVERDUE",
        await tenantTimeZone(prisma as any),
        "NOT_PAID",
      );
      expect(update.mock.calls[0][0].data.status).toBe("PARTIAL");
      expect(update.mock.calls[0][0].data).not.toHaveProperty("paidAt");
      shared.mockRestore();
    });

    it.each([
      ["SENT", 40, "PARTIAL"],
      ["SENT", 100, "PAID"],
      ["PARTIAL", 60, "PAID"],
    ])(
      "7: unchanged: a %s invoice with a %d payment records and reaches %s",
      async (status, amount, expected) => {
        const payments = status === "PARTIAL" ? [{ amount: 40 }] : [];
        const { update, create } = arm({ status, total: 100, payments });
        await service.recordPayment("inv-1446", { amount, method: "CASH" as any }, TEST_RECORDER);
        expect(create).toHaveBeenCalledTimes(1);
        expect(update.mock.calls[0][0].data.status).toBe(expected);
        if (expected === "PAID") expect(update.mock.calls[0][0].data.paidAt).toBeInstanceOf(Date);
      },
    );

    it("no payment path resolves or freezes issue display units or base words any more (SA-827 / SA-1029 retired)", async () => {
      // L-422: arm() resets these mocks on every pass, so each pass's calls are read inside the loop, keyed by its
      // status. An assertion after the loop would see only the last pass and stay green on a DRAFT-pass call.
      const helpers = {
        resolveIssueDisplayUnits,
        loadDraftBaseLabels,
        writeIssueDisplayUnits,
        writeIssueBaseLabels,
      };
      const callsByPass: Record<string, Record<string, number>> = {};
      for (const status of ["DRAFT", "SENT"]) {
        arm({ status });
        await service
          .recordPayment("inv-1446", { amount: 40, method: "CASH" as any }, TEST_RECORDER)
          .catch(() => undefined);
        callsByPass[status] = Object.fromEntries(
          Object.entries(helpers).map(([name, fn]) => [name, (fn as jest.Mock).mock.calls.length]),
        );
      }
      const none = {
        resolveIssueDisplayUnits: 0,
        loadDraftBaseLabels: 0,
        writeIssueDisplayUnits: 0,
        writeIssueBaseLabels: 0,
      };
      expect(callsByPass).toEqual({ DRAFT: none, SENT: none });
    });
  });

  describe("recordPayment — SA-121: dto.amount is rounded to the cent", () => {
    it("a sub-cent amount (10.005) is stored cent-exact, not silently truncated", async () => {
      const create = jest.fn();
      prisma.tenantTransaction.mockImplementation(async (fn: any) =>
        fn({
          $executeRaw: jest.fn(), // SA-404f F1: lockInvoicesForPayment
          invoice: {
            findMany: jest.fn(async () => []),
            findUnique: jest.fn().mockResolvedValue({ id: "inv-sa121", total: 100, payments: [] }),
            update: jest.fn().mockResolvedValue({ id: "inv-sa121" }),
          },
          invoicePayment: {
            create: create.mockResolvedValue({ id: "pay-x" }),
            findMany: jest.fn(async () => []),
          },
          auditLog: { create: jest.fn() },
        }),
      );

      await service.recordPayment(
        "inv-sa121",
        { amount: 10.005, method: "CASH" as any },
        TEST_RECORDER,
      );

      expect(create).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ amount: 10.01 }) }),
      );
    });
  });

  describe("recordPayment", () => {
    it("should throw NotFoundException when transaction does not exist", async () => {
      // recordPayment uses tenantTransaction (not $transaction)
      prisma.tenantTransaction.mockImplementation(async (fn: any) => {
        const tx = {
          $executeRaw: jest.fn(), // SA-404f F1: lockInvoicesForPayment
          invoice: {
            findMany: jest.fn(async () => []),
            findUnique: jest.fn().mockResolvedValue(null),
          },
          transaction: { findUnique: jest.fn().mockResolvedValue(null) },
          invoicePayment: { create: jest.fn() },
          payment: { create: jest.fn() },
        };
        return fn(tx);
      });

      await expect(
        service.recordPayment("nonexistent", { amount: 50, method: "CASH" as any }, TEST_RECORDER),
      ).rejects.toThrow(NotFoundException);
    });
  });

  // ─── getPdfUrl ────────────────────────────────────────────────────────────

  describe("recordPayment — SA-404f F1: lock (Order →) Invoice BEFORE reading its status", () => {
    it("takes the Invoice row lock first, so a committed VOID is seen and refused, never written over", async () => {
      const log: string[] = [];
      prisma.tenantTransaction.mockImplementation(async (fn: any) =>
        fn({
          $executeRaw: jest.fn(async (strings: TemplateStringsArray) => {
            if (strings.join("?").includes("SAVEPOINT")) return; // the history line's, not a lock
            log.push(strings.join("?").includes('"Order"') ? "lock Order" : "lock Invoice");
          }),
          invoice: {
            findMany: jest.fn(async () => [{ orderId: "ord-1" }]),
            findUnique: jest.fn(async () => {
              log.push("read status");
              return { id: "inv-v", status: "VOID", total: 50, payments: [] };
            }),
            update: jest.fn(),
          },
          invoicePayment: { create: jest.fn() },
        }),
      );
      await expect(
        service.recordPayment("inv-v", { amount: 10, method: "CASH" as any }, TEST_RECORDER),
      ).rejects.toEqual(
        expect.objectContaining({
          response: expect.objectContaining({
            code: API_ERROR_CODES.INVOICE_NOT_PAYABLE,
            reason: "VOID",
          }),
        }),
      ); // W-1446: the coded refusal (SA-1326), read on the locked row
      expect(log).toEqual(["lock Order", "lock Invoice", "read status"]);
    });
  });

  describe("recordPayment — G4: a counter invoice joins the end-of-day close like the office door", () => {
    const DB_NOW = new Date("2026-10-09T17:30:00.000Z");
    const CLOSE_END = new Date("2026-10-09T17:00:00.000Z");

    function setup(opts: { counter: boolean; closeEnd?: Date; dbNow?: Date }) {
      const log: string[] = [];
      const create = jest.fn(async () => ({ id: "pay-1" }));
      // counterPay.scope reads the order through forTenant() BEFORE the transaction.
      prisma.forTenant.mockReturnValue({
        order: {
          findFirst: jest.fn(async () =>
            opts.counter ? { counterSale: true, registerKey: "r1" } : null,
          ),
        },
        // SA-827: the pre-tx status read (an issued invoice resolves nothing)
        invoice: {
          findUnique: jest.fn(async () => ({ status: "SENT", tenantId: "tenant-acme-1" })),
        },
      } as never);
      prisma.tenantTransaction.mockImplementation(async (fn: any) =>
        fn({
          $executeRaw: jest.fn(async (strings: TemplateStringsArray) => {
            const q = strings.join("?");
            if (q.includes("SAVEPOINT")) return; // the history line's, not a lock
            log.push(
              q.includes("counter-close")
                ? "lock close"
                : q.includes('"Order"')
                  ? "lock Order"
                  : "lock Invoice",
            );
          }),
          $queryRaw: jest.fn(async () => {
            log.push("db clock");
            return [{ now: opts.dbNow ?? DB_NOW }];
          }),
          orderReviewFlag: { findMany: jest.fn(async () => []) }, // SA-1124 PR-1b: no open price review
          counterDayClose: {
            // The latest-standing-close read answers with its windowEnd; the closed-window question (assertOpen: is this
            // instant inside a window?) is answered from the same close, whose window ends at closeEnd.
            findFirst: jest.fn(async ({ where }: any) => {
              if (!opts.closeEnd) return null;
              if (where?.windowEnd?.gt)
                return where.windowEnd.gt < opts.closeEnd ? { id: "close" } : null;
              return { windowEnd: opts.closeEnd };
            }),
          },
          invoice: {
            findMany: jest.fn(async () => [{ orderId: "ord-1" }]),
            findUnique: jest.fn(async () => ({
              id: "inv-c",
              orderId: "ord-1",
              status: "SENT",
              total: 100,
              payments: [],
            })),
            update: jest.fn().mockResolvedValue({ id: "inv-c" }),
          },
          invoicePayment: {
            create: create.mockResolvedValue({ id: "pay-x" }),
            findMany: jest.fn(async () => []),
          },
          auditLog: { create: jest.fn() },
        }),
      );
      return { log, create };
    }

    it("counter invoice: the shared close lock is the FIRST statement and paidAt is the database clock", async () => {
      const { log, create } = setup({ counter: true });
      const fixedApp = new Date("2020-01-01T00:00:00.000Z");
      jest.useFakeTimers({ doNotFake: ["nextTick", "setImmediate"] }).setSystemTime(fixedApp);
      try {
        await service.recordPayment("inv-c", { amount: 10, method: "CASH" as any }, TEST_RECORDER);
      } finally {
        jest.useRealTimers();
      }
      expect(log[0]).toBe("lock close");
      expect(log.slice(0, 3)).toEqual(["lock close", "lock Order", "lock Invoice"]);
      expect(create).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ paidAt: DB_NOW }) }),
      );
    });

    it("counter invoice: CASH dated before a standing close is refused DAY_CLOSED_FOR_PAYMENT_DATE and nothing is created", async () => {
      // the DB clock reads BEFORE the standing close's cutoff, so the row would land inside a closed window
      const { create } = setup({
        counter: true,
        closeEnd: CLOSE_END,
        dbNow: new Date("2026-10-09T16:00:00.000Z"),
      });
      await expect(
        service.recordPayment("inv-c", { amount: 10, method: "CASH" as any }, TEST_RECORDER),
      ).rejects.toMatchObject({ response: { code: "DAY_CLOSED_FOR_PAYMENT_DATE" } });
      expect(create).not.toHaveBeenCalled();
    });

    it("counter invoice: a CHECK dated AFTER the standing close's cutoff is accepted", async () => {
      const { create } = setup({
        counter: true,
        closeEnd: CLOSE_END,
        dbNow: new Date("2026-10-09T18:00:00.000Z"), // the database clock, after windowEnd
      });
      await service.recordPayment("inv-c", { amount: 10, method: "CHECK" as any }, TEST_RECORDER);
      expect(create).toHaveBeenCalledTimes(1);
    });

    it("counter invoice: a CHECK whose date falls INSIDE the closed window is refused (a check moves the closed Z's money in)", async () => {
      const { create } = setup({
        counter: true,
        closeEnd: CLOSE_END,
        dbNow: new Date("2026-10-09T16:00:00.000Z"), // before windowEnd: inside the closed day
      });
      await expect(
        service.recordPayment("inv-c", { amount: 10, method: "CHECK" as any }, TEST_RECORDER),
      ).rejects.toMatchObject({ response: { code: "COUNTER_SALE_DAY_CLOSED" } });
      expect(create).not.toHaveBeenCalled();
    });

    it("non-counter invoice: no close lock, no DB clock read, app-clock paidAt, behaviour unchanged", async () => {
      const { log, create } = setup({ counter: false });
      const fixedApp = new Date("2020-01-01T00:00:00.000Z");
      jest.useFakeTimers({ doNotFake: ["nextTick", "setImmediate"] }).setSystemTime(fixedApp);
      try {
        await service.recordPayment("inv-c", { amount: 10, method: "CASH" as any }, TEST_RECORDER);
      } finally {
        jest.useRealTimers();
      }
      expect(log).toEqual(["lock Order", "lock Invoice"]);
      expect(create).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ paidAt: fixedApp }) }),
      );
    });
  });

  describe("getPdfUrl", () => {
    it("returns the tenant renderer's url for an invoice id", async () => {
      invoiceService.getOrGenerate.mockResolvedValue("https://r2.example.com/invoice.pdf");
      const result = await service.getPdfUrl("inv-1");
      expect(result).toEqual({ url: "https://r2.example.com/invoice.pdf" });
      expect(invoiceService.getOrGenerate).toHaveBeenCalledWith("inv-1");
    });
  });

  // ─── getSummary ───────────────────────────────────────────────────────────

  describe("getSummary", () => {
    it("REG-B440-summary: totalRevenue is accrual net sales (gross - creditNotes - externalRefunds), never a paidAt-windowed aggregate", async () => {
      // getSummary now uses invoice/invoicePayment, not transaction/payment
      // B440: gross 500, CN 200, external refund 50 -> net 250 (the same
      // fixture as invoiced-sales.spec.ts's REG-B440-net).
      prisma.invoice.aggregate.mockResolvedValue({ _sum: { total: 500, taxAmount: 0 } });
      prisma.creditNote.aggregate.mockResolvedValue({ _sum: { amount: 200 } });
      prisma.return.aggregate.mockResolvedValue({ _sum: { refundAmount: 50 } });
      prisma.invoice.findMany.mockResolvedValue([
        { total: 200, payments: [{ amount: 50, status: "PAID" }] },
        { total: 300, payments: [{ amount: 100, status: "PAID" }] },
      ]);
      prisma.invoicePayment.aggregate.mockResolvedValue({ _sum: { amount: 1500 } });
      prisma.$queryRaw.mockImplementation(
        receivablesFromFindMany(prisma, () => [{ count: 3 }]) as any,
      ); // SA-770: the overdue count is the balance-due SQL

      const result = await service.getSummary();

      expect(result.totalRevenue).toBe(250);
      expect(result.grossRevenue).toBe(500);
      expect(result.creditNotes).toBe(200);
      expect(result.externalRefunds).toBe(50);
      expect(result.outstandingReceivables).toBe(350); // (200-50) + (300-100)
      expect(result.paymentsThisWeek).toBe(1500);
      expect(result.overdueCount).toBe(3);

      // B440: revenue is never sourced from a paidAt-windowed aggregate.
      for (const call of prisma.invoice.aggregate.mock.calls) {
        expect(call[0]?.where?.paidAt).toBeUndefined();
      }
    });

    it("should handle empty data gracefully", async () => {
      prisma.invoice.aggregate.mockResolvedValue({ _sum: { total: null, taxAmount: null } });
      prisma.creditNote.aggregate.mockResolvedValue({ _sum: { amount: null } });
      prisma.return.aggregate.mockResolvedValue({ _sum: { refundAmount: null } });
      prisma.invoice.findMany.mockResolvedValue([]);
      prisma.invoicePayment.aggregate.mockResolvedValue({ _sum: { amount: null } });
      prisma.$queryRaw.mockImplementation(
        receivablesFromFindMany(prisma, () => [{ count: 0 }]) as any,
      );

      const result = await service.getSummary();

      expect(result).toEqual({
        totalRevenue: 0,
        grossRevenue: 0,
        creditNotes: 0,
        externalRefunds: 0,
        outstandingReceivables: 0,
        paymentsThisWeek: 0,
        overdueCount: 0,
      });
    });

    it("SA-770: overdueCount counts invoices with a BALANCE DUE � tenant-scoped, bound, never invoice.count", async () => {
      prisma.invoice.aggregate.mockResolvedValue({ _sum: { total: 0, taxAmount: 0 } });
      prisma.creditNote.aggregate.mockResolvedValue({ _sum: { amount: 0 } });
      prisma.return.aggregate.mockResolvedValue({ _sum: { refundAmount: 0 } });
      prisma.invoice.findMany.mockResolvedValue([]);
      prisma.invoicePayment.aggregate.mockResolvedValue({ _sum: { amount: 0 } });
      prisma.getTenantId.mockReturnValue("tenant-acme");
      // COUNT(*) comes back from Postgres as a bigint
      prisma.$queryRaw.mockImplementation(
        receivablesFromFindMany(prisma, () => [{ count: BigInt(2) }]) as any,
      );

      const result = await service.getSummary();

      expect(result.overdueCount).toBe(2);
      expect(prisma.invoice.count).not.toHaveBeenCalled(); // the status + due-date-only count was the bug
      const { sql, values } = prisma.$queryRaw.mock.calls
        .map((c: any[]) => c[0])
        .find((q: unknown) => !isReceivablesStatement(q)) as {
        sql: string;
        values: unknown[];
      };
      expect(values).toEqual(
        expect.arrayContaining(["tenant-acme", "SENT", "VIEWED", "PARTIAL", "OVERDUE", "PAID"]),
      );
      expect(sql).not.toContain("tenant-acme");
      expect(sql).toMatch(/"i"\."total"\s*-\s*COALESCE\(/); // the balance predicate is in the query
    });
  });

  // ─── SA-770: an overpaid open invoice never makes an overdue figure negative ──
  describe("getCustomerBalanceSummary — per-customer overdue is clamped (SA-770)", () => {
    const PAST = new Date("2020-01-01T00:00:00.000Z");
    const FUTURE = new Date("2099-01-01T00:00:00.000Z");
    const customer = { id: "c1", businessName: "Acme", contactName: null, phone: null };
    const inv = (id: string, total: number, paid: number, dueDate: Date, status = "SENT") => ({
      id,
      customerId: "c1",
      customer,
      status,
      total,
      dueDate,
      payments: paid ? [{ amount: paid, status: "PAID" }] : [],
    });
    const run = async (rows: any[]) => {
      prisma.tenantConfig.findUnique.mockResolvedValue(null);
      prisma.invoice.findMany.mockResolvedValue(rows);
      const res: any = await service.getCustomerBalanceSummary();
      return res.data[0];
    };

    it("an overpaid open past-due invoice contributes 0, not a negative", async () => {
      const row = await run([inv("over", 100, 110, PAST)]);
      expect(row.overdue).toBe(0);
    });

    it("a mix: only the genuinely overdue invoice counts (before the fix: 50 - 10 = 40)", async () => {
      const row = await run([inv("over", 100, 110, PAST), inv("owes", 50, 0, PAST, "OVERDUE")]);
      expect(row.overdue).toBe(50);
    });

    it("overdue is the sum of the POSITIVE balances of open past-due invoices, in cents", async () => {
      const row = await run([
        inv("a", 0.1, 0, PAST),
        inv("b", 0.2, 0, PAST),
        inv("partial", 100, 40, PAST, "PARTIAL"),
        inv("exact", 80, 80, PAST),
        inv("over", 30, 90, PAST),
        inv("not-due", 500, 0, FUTURE),
      ]);
      expect(row.overdue).toBe(60.3);
    });
  });

  // ─── SA-770 row 310: every receivable / aging / AR figure is the clamped invoice balance ──
  // An OVERPAID open invoice (P-3 keeps it out of PAID) must never net against what other customers
  // owe: each invoice contributes max(0, roundMoney(total - confirmed payments)). Float dust (11 x $0.10
  // against $1.10) must not become a phantom receivable either.
  describe("SA-770 row 310 — receivables, aging and per-customer figures use the clamped balance", () => {
    const PAST = new Date("2020-01-01T00:00:00.000Z");
    const FUTURE = new Date("2099-01-01T00:00:00.000Z");
    const cust = { id: "c1", businessName: "Acme", contactName: null, phone: null };
    const pay = (amount: number) => ({ amount, status: "PAID", method: "CASH" });
    const row = (id: string, total: number, payments: any[], dueDate: Date, status = "SENT") => ({
      id,
      invoiceNumber: id.toUpperCase(),
      customerId: "c1",
      customer: cust,
      status,
      total,
      dueDate,
      issueDate: PAST,
      payments,
    });
    const overpaid = () => row("over", 100, [pay(130)], PAST);
    const owing = () => row("owes", 50, [], PAST, "OVERDUE");
    // 11 x $0.10 sums to 1.0999999999999999 in floats: a phantom $2e-16 balance against $1.10
    const dusty = () =>
      row(
        "dust",
        1.1,
        Array.from({ length: 11 }, () => pay(0.1)),
        FUTURE,
      );

    beforeEach(() => {
      prisma.tenantConfig.findUnique.mockResolvedValue(null);
      prisma.invoice.aggregate.mockResolvedValue({ _sum: { total: 0, taxAmount: 0 } });
      prisma.creditNote.aggregate.mockResolvedValue({ _sum: { amount: 0 } });
      prisma.return.aggregate.mockResolvedValue({ _sum: { refundAmount: 0 } });
      prisma.invoicePayment.aggregate.mockResolvedValue({ _sum: { amount: 0 } });
      prisma.$queryRaw.mockImplementation(
        receivablesFromFindMany(prisma, () => [{ count: 0 }]) as any,
      );
    });

    it("getSummary: receivables = ONLY the owing balance (overpaid + owing: 50, not 50 - 30 = 20)", async () => {
      prisma.invoice.findMany.mockResolvedValue([overpaid(), owing()]);
      const res = await service.getSummary();
      expect(res.outstandingReceivables).toBe(50);
    });

    it("getSummary: float dust is not a receivable", async () => {
      prisma.invoice.findMany.mockResolvedValue([dusty()]);
      expect((await service.getSummary()).outstandingReceivables).toBe(0);
    });

    it("guard: getMobileDashboard totalOutstanding sums only owing balances (overpaid + owing across customers)", async () => {
      const other = { ...owing(), id: "owes2", customerId: "c2", total: 25 };
      prisma.invoice.findMany.mockResolvedValue([overpaid(), owing(), other]);
      expect((await service.getMobileDashboard()).totalOutstanding).toBe(75);
    });

    it("getMobileDashboard: float dust is exactly 0, not 2e-16", async () => {
      prisma.invoice.findMany.mockResolvedValue([dusty()]);
      expect((await service.getMobileDashboard()).totalOutstanding).toBe(0);
    });

    // SA-1551 R2: getSummary and getMobileDashboard read what is owed through the one receivables statement, whose
    // paid column counts CONFIRMED (PAID) payments only (confirmedPaidSql), never an open-status findMany of their own.
    it("getSummary and getMobileDashboard read owed money through the receivables statement (confirmed rows only)", async () => {
      prisma.invoice.findMany.mockResolvedValue([]);
      await service.getSummary();
      await service.getMobileDashboard();
      const statements = prisma.$queryRaw.mock.calls
        .map((c: any[]) => c[0] as { sql: string; values: unknown[] })
        .filter((q) => isReceivablesStatement(q));
      expect(statements).toHaveLength(2);
      for (const q of statements) {
        expect(q.sql).toMatch(/p\."status" = (\?|\$\d+)::"PaymentStatus"/);
        expect(q.values).toContain("PAID");
      }
      const openReads = prisma.invoice.findMany.mock.calls.filter((c: any[]) =>
        c[0]?.where?.status?.in?.includes("SENT"),
      );
      expect(openReads).toEqual([]);
    });

    it("getFinanceDashboard: AR aging never goes negative and its buckets sum to the total", async () => {
      prisma.invoice.findMany.mockResolvedValue([overpaid(), owing(), dusty()]);
      const { arAging } = await service.getFinanceDashboard();
      expect(arAging.total).toBe(50); // the dust invoice adds exactly 0
      expect(
        arAging.days90plus +
          arAging.current +
          arAging.days1_30 +
          arAging.days31_60 +
          arAging.days61_90,
      ).toBe(arAging.total);
      for (const b of [
        arAging.current,
        arAging.days1_30,
        arAging.days31_60,
        arAging.days61_90,
        arAging.days90plus,
      ])
        expect(b).toBeGreaterThanOrEqual(0);
      expect(arAging.current).toBe(0); // float dust did not land in "current"
    });

    it("W-1492: getFinanceDashboard ranks the top 5 owers by owed (not openBalance) and names them", async () => {
      const inv = (n: number, total: number, extra: Record<string, unknown> = {}) => ({
        ...row(`i${n}`, total, [], PAST, "OVERDUE"),
        customerId: `c${n}`,
        customer: { id: `c${n}`, businessName: `Acme ${n}`, contactName: null, phone: null },
        ...extra,
      });
      prisma.invoice.findMany.mockResolvedValue([
        inv(1, 10),
        inv(2, 20),
        inv(3, 30),
        inv(4, 40),
        inv(5, 50),
        inv(6, 60, { customer: null }), // a customer the name lookup cannot find
        // delivered, unsent: its own line, owes nothing yet, so never a top ower (openBalance would rank it first)
        inv(7, 500, { status: "DRAFT", order: { status: "DELIVERED" } }),
      ]);
      const { arAging } = await service.getFinanceDashboard();
      expect(arAging.topOwers.map((o: { customerId: string }) => o.customerId)).toEqual([
        "c6",
        "c5",
        "c4",
        "c3",
        "c2",
      ]);
      expect(arAging.topOwers[1]).toMatchObject({ owed: 50, customerName: "Acme 5" });
      expect(arAging.topOwers[0].customerName).toBe(""); // the sibling lookups' fallback; the web card labels it
      expect(arAging.deliveredNotInvoiced).toBe(500);
      expect(arAging.oldestOverdue).toHaveLength(5);
      expect(arAging.oldestOverdue[0]).toMatchObject({ customerId: "c6", balance: 60 });
    });

    it("W-1492: with 5 or fewer owers the top owers sum to the aging total", async () => {
      prisma.invoice.findMany.mockResolvedValue([overpaid(), owing(), dusty()]);
      const { arAging } = await service.getFinanceDashboard();
      expect(arAging.topOwers.reduce((n: number, o: { owed: number }) => n + o.owed, 0)).toBe(
        arAging.total,
      );
      expect(arAging.oldestOverdue.map((o: { balance: number }) => o.balance)).toEqual([50]);
    });

    it("guard: getFinanceDashboard's summary-table 'due' is the clamped balance", async () => {
      // "due" is what is still owed on the invoices issued in the period (SA-1551 R2 reads it from the aging rows)
      const today = new Date();
      prisma.invoice.findMany.mockResolvedValue([
        { ...overpaid(), issueDate: today },
        { ...owing(), issueDate: today },
      ]);
      const { summaryTable } = await service.getFinanceDashboard();
      expect(summaryTable.today.due).toBe(50);
    });

    it("getFinanceDashboard: the summary-table 'due' of float dust is exactly 0", async () => {
      prisma.invoice.findMany.mockResolvedValue([dusty()]);
      const { summaryTable } = await service.getFinanceDashboard();
      expect(summaryTable.today.due).toBe(0);
    });

    // Non-trivial bucket arithmetic: cents spread across ALL FIVE buckets, each bucket's sum needing a
    // round, and the total equal to the rounded sum of the buckets.
    const daysAgo = (n: number) => new Date(Date.now() - n * 86400000);
    const spread = () => [
      row("b0", 0.1, [], FUTURE),
      row("b1", 0.2, [], daysAgo(5), "OVERDUE"),
      row("b1x", 0.1, [], daysAgo(6), "OVERDUE"),
      row("b2", 0.3, [], daysAgo(20), "OVERDUE"),
      row("b3", 0.4, [], daysAgo(40), "OVERDUE"),
      row("b4", 0.7, [], daysAgo(90), "OVERDUE"),
      row("b4x", 0.2, [], daysAgo(91), "OVERDUE"),
      overpaid(),
    ];
    it("getFinanceDashboard: cents across different buckets round, and the buckets sum to the total", async () => {
      prisma.invoice.findMany.mockResolvedValue(spread());
      const { arAging } = await service.getFinanceDashboard();
      expect([
        arAging.current,
        arAging.days1_30,
        arAging.days31_60,
        arAging.days61_90,
        arAging.days90plus,
      ]).toEqual([0.1, 0.6, 0.4, 0.7, 0.2]); // 0.2+0.1+0.3 would be float dust unrounded
      expect(arAging.total).toBe(2.0);
    });

    it("getArAgingInvoices: per-bucket totals and the grand total are rounded to cents (they agree with the dashboard)", async () => {
      prisma.invoice.findMany.mockResolvedValue(spread());
      const res: any = await service.getArAgingInvoices();
      const vals = Object.entries(res.totals).filter(([k]) => k !== "total");
      // current | 1-30 (0.2 + 0.1 + 0.3 = 0.6000000000000001 unrounded) | 31-60 | 61-90 | 90+
      expect(vals.map(([, v]) => v)).toEqual([0.1, 0.6, 0.4, 0.7, 0.2]);
      expect(res.totals.total).toBe(2.0);
    });

    it("getArAgingInvoices: the overpaid and the dust invoices are absent; totals = the owing balance", async () => {
      prisma.invoice.findMany.mockResolvedValue([overpaid(), owing(), dusty()]);
      const res: any = await service.getArAgingInvoices();
      const ids = Object.values(res.buckets)
        .flat()
        .map((e: any) => e.id);
      expect(ids).toEqual(["owes"]);
      expect(res.totals.total).toBe(50);
    });

    it("getArAgingDetails: rows with no balance (overpaid, dust) are filtered out", async () => {
      prisma.invoice.findMany.mockResolvedValue([overpaid(), owing(), dusty()]);
      const res: any = await service.getArAgingDetails();
      expect(res.data.map((r: any) => r.id)).toEqual(["owes"]);
      expect(res.data[0].balance).toBe(50);
    });

    it("getCustomerBalanceSummary: the per-customer balance is the sum of CLAMPED balances; closingBalance stays SIGNED (a net position)", async () => {
      prisma.invoice.findMany.mockResolvedValue([overpaid(), owing()]);
      const [c] = ((await service.getCustomerBalanceSummary()) as any).data;
      expect(c.balance).toBe(50); // before: 50 + (100 - 130) = 20
      expect(c.overdue).toBe(50);
      // closingBalance = invoiced - received, deliberately signed: Dr/Cr indicator (a net, never clamped)
      expect(c.closingBalance).toBe(150 - 130);
      prisma.invoice.findMany.mockResolvedValue([overpaid()]);
      const [o] = ((await service.getCustomerBalanceSummary()) as any).data;
      expect({ closing: o.closingBalance, ind: o.indicator, balance: o.balance }).toEqual({
        closing: -30,
        ind: "Cr",
        balance: 0,
      });
    });

    it("getCustomerBalanceSummary: float dust in the net position reads as zero ('—'), not Dr; the sign is kept", async () => {
      // 1.1 invoiced, 11 x $0.10 received: 1.1 - 1.0999999999999999 = 2e-16 unrounded
      prisma.invoice.findMany.mockResolvedValue([dusty()]);
      const [c] = ((await service.getCustomerBalanceSummary()) as any).data;
      expect({ closing: c.closingBalance, ind: c.indicator }).toEqual({
        closing: 0,
        ind: "—",
      });
      // still signed: an overpayment is a credit
      prisma.invoice.findMany.mockResolvedValue([overpaid()]);
      const [o] = ((await service.getCustomerBalanceSummary()) as any).data;
      expect({ closing: o.closingBalance, ind: o.indicator }).toEqual({ closing: -30, ind: "Cr" });
    });

    // OWNER RULING 2026-10-11 (supersedes the row-310 pin that read 0 here): the Receivable Summary
    // report alone shows an overpayment as a NEGATIVE invoice-row balance. Every other surface stays
    // clamped (overdue-readers-inventory.spec.ts pins that `signedBalance` is used by this reader only).
    describe("getReceivableSummary — signed invoice-row balance (owner ruling 2026-10-11)", () => {
      const summaryRows = async (invoices: any[]) => {
        prisma.invoice.findMany.mockResolvedValue(invoices);
        prisma.creditNote.findMany.mockResolvedValue([]);
        prisma.invoicePayment.findMany.mockResolvedValue([]);
        const res: any = await service.getReceivableSummary();
        return res.data.filter((r: any) => r.type === "INVOICE");
      };

      it("an overpaid PAID invoice shows -10.00; the surplus is also visible on the PAYMENT row", async () => {
        const paidOver = row("po", 100, [pay(110)], PAST, "PAID");
        prisma.invoice.findMany.mockResolvedValue([paidOver, owing()]);
        prisma.creditNote.findMany.mockResolvedValue([]);
        prisma.invoicePayment.findMany.mockResolvedValue([
          {
            id: "p1",
            paymentNumber: "PAY-1",
            createdAt: PAST,
            status: "PAID",
            amount: 110,
            invoice: { invoiceNumber: "PO", customer: cust },
          },
        ]);
        const res: any = await service.getReceivableSummary();
        const inv = res.data.filter((r: any) => r.type === "INVOICE");
        expect(inv.map((r: any) => [r.transactionNumber, r.balance])).toEqual([
          ["PO", -10],
          ["OWES", 50],
        ]);
        expect(res.data.find((r: any) => r.type === "PAYMENT").total).toBe(110);
      });

      it("exactly paid reads 0 and a partial payment reads a positive balance", async () => {
        const rows = await summaryRows([
          row("exact", 100, [pay(100)], PAST, "PAID"),
          row("part", 100, [pay(40)], PAST, "PARTIAL"),
        ]);
        expect(rows.map((r: any) => [r.transactionNumber, r.balance])).toEqual([
          ["EXACT", 0],
          ["PART", 60],
        ]);
      });

      it("an overpaid + owing pair: each row keeps its own sign (no netting inside a row)", async () => {
        const rows = await summaryRows([overpaid(), owing()]);
        expect(rows.map((r: any) => [r.transactionNumber, r.balance])).toEqual([
          ["OVER", -30],
          ["OWES", 50],
        ]);
      });

      it("float dust (11 x $0.10 against $1.10) reads 0, never -2e-16 / 2e-16", async () => {
        const rows = await summaryRows([dusty()]);
        expect(Object.is(rows[0].balance, 0)).toBe(true);
      });

      it("only confirmed payments count: a VOID payment does not make the row negative", async () => {
        const rows = await summaryRows([
          row("v", 100, [{ amount: 100, status: "VOID", method: "CASH" }], PAST, "SENT"),
        ]);
        expect(rows[0].balance).toBe(100);
      });
    });

    it("getInvoiceDetailsReport: an overpaid row shows balance 0 (paid > total stays visible), not a negative", async () => {
      prisma.invoice.findMany.mockResolvedValue([overpaid()]);
      const res: any = await service.getInvoiceDetailsReport();
      expect(res.data[0]).toMatchObject({ total: 100, paid: 130, balance: 0 });
    });

    it("getBadDebtsReport: the footer total is the sum of clamped balances", async () => {
      const wo = (id: string, total: number, paid: number) => ({
        ...row(id, total, paid ? [pay(paid)] : [], PAST, "WRITTEN_OFF"),
        writtenOffAt: PAST,
        writeOffReason: null,
      });
      prisma.invoice.findMany.mockResolvedValue([wo("a", 100, 130), wo("b", 40, 0)]);
      const res: any = await service.getBadDebtsReport();
      expect(res.data.map((r: any) => r.balance)).toEqual([0, 40]);
      expect(res.total).toBe(40);
    });
  });

  // ─── P5-12: VOID payments must never count as money received ────────────────

  describe("P5-12 — VOID payments excluded from bookkeeping money figures", () => {
    // The Prisma mock does not itself apply relation `where` filters, so we
    // simulate the DB: return an invoice's payments already filtered per the
    // scoped include/select the service passes. This ties each assertion to the
    // service actually excluding VOID — a regressed (unfiltered) query would see
    // the full `_allPayments` set (including the bounced payment) and fail.
    const applyScopedPayments = (row: any, args: any) => {
      const cond = args?.include?.payments?.where?.status ?? args?.select?.payments?.where?.status;
      const all: any[] = row._allPayments ?? [];
      const payments = all.filter((p) => {
        if (cond === undefined) return true;
        // F03 narrowed these reads from `{ not: "VOID" }` to the CONFIRMED
        // predicate (`"PAID"`); simulate both shapes so the assertions below
        // still pin NUMBERS rather than a query shape.
        if (typeof cond === "string") return p.status === cond;
        if (cond.not !== undefined) return p.status !== cond.not;
        return true;
      });
      const { _allPayments, ...rest } = row;
      return { ...rest, payments };
    };

    it("(a) recordPayment: a fully-bounced (VOID) payment leaves the invoice open, so a new payment is NOT rejected as already paid", async () => {
      // Invoice fully "covered" by a single VOID (bounced-check) payment.
      const bouncedInvoice = {
        id: "inv-void",
        customerId: "cust-1",
        invoiceNumber: "INV-VOID",
        status: "OVERDUE" as const,
        issueDate: new Date(),
        total: 100,
        _allPayments: [{ id: "pay-1", amount: 100, status: "VOID" }],
      };

      prisma.invoice.findUnique.mockImplementation(async (args: any) =>
        applyScopedPayments(bouncedInvoice, args),
      );
      prisma.invoice.update.mockResolvedValue({
        id: "inv-void",
        status: "PARTIAL",
        customerId: "cust-1",
        issueDate: new Date(),
        total: 100,
        invoiceNumber: "INV-VOID",
        customer: { id: "cust-1", businessName: "Acme" },
        order: null,
        payments: [{ id: "pay-2", amount: 40, status: "PAID" }],
      });

      // With the VOID payment excluded, alreadyPaid = 0 and remaining = 100,
      // so this must succeed instead of throwing "already fully paid".
      const result = await service.recordPayment(
        "inv-void",
        {
          amount: 40,
          method: "CASH" as any,
        },
        TEST_RECORDER,
      );

      expect(result.totalOwed).toBe(100);
      // Proves the guard was passed and the new payment was written.
      expect(prisma.invoicePayment.create).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ amount: 40 }) }),
      );
      // Proves the fix is at the payment level (scoped include), not just invoice
      // status. F03 narrowed the include to the CONFIRMED predicate, which still
      // excludes VOID (it is strictly narrower than `not: VOID`).
      expect(prisma.invoice.findUnique).toHaveBeenCalledWith(
        expect.objectContaining({
          include: { payments: { where: { status: "PAID" } } },
        }),
      );
    });

    it("(b) getSummary: a VOID payment does not reduce outstanding receivables, and paymentsThisWeek excludes VOID", async () => {
      prisma.invoice.aggregate.mockResolvedValue({ _sum: { total: 100 } });
      prisma.invoicePayment.aggregate.mockResolvedValue({ _sum: { amount: 0 } });
      prisma.invoice.count.mockResolvedValue(0);
      // One OPEN invoice of 100 whose only payment bounced (VOID).
      prisma.invoice.findMany.mockImplementation(async (args: any) => [
        applyScopedPayments({ total: 100, _allPayments: [{ amount: 100, status: "VOID" }] }, args),
      ]);

      const result = await service.getSummary();

      // Full 100 is still outstanding — the bounced payment must not net it out.
      expect(result.outstandingReceivables).toBe(100);
      // The weekly-receipts aggregate must exclude VOID at the payment level —
      // F03's CONFIRMED predicate does that and drops DRAFT as well.
      expect(prisma.invoicePayment.aggregate).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ status: "PAID" }),
        }),
      );
    });

    it("(b') getReceivableSummary: a VOID payment does not reduce the reported invoice balance", async () => {
      const bounced = {
        id: "inv-2",
        invoiceNumber: "INV-2",
        status: "OVERDUE" as const,
        issueDate: new Date(),
        total: 100,
        customer: { id: "cust-1", businessName: "Acme" },
        _allPayments: [{ id: "p", amount: 100, status: "VOID" }],
      };
      prisma.invoice.findMany.mockImplementation(async (args: any) => [
        applyScopedPayments(bounced, args),
      ]);
      // creditNote.findMany and invoicePayment.findMany default to [] in the mock.

      const result = await service.getReceivableSummary("2025-01-01", "2025-12-31");
      const invoiceRow = result.data.find((r) => r.type === "INVOICE");

      expect(invoiceRow?.balance).toBe(100);
    });
  });

  // ─── B312: this ledger writer had NO status guard at all — unlike invoices.service's
  // recordPayment (which refuses VOID), a WRITTEN_OFF invoice's `remaining` balance is still
  // > 0 (write-off doesn't touch `total`), so this second, weaker path would happily flip a
  // forgiven invoice back to PARTIAL/PAID as if it were still collectible.
  describe("REG-B312 recordPayment refuses a VOID or WRITTEN_OFF invoice", () => {
    it("refuses a WRITTEN_OFF invoice instead of resurrecting it", async () => {
      prisma.invoice.findUnique.mockResolvedValue({
        id: "inv-wo",
        status: "WRITTEN_OFF",
        total: 100,
        payments: [], // remaining = 100 > 0 — the old `remaining <= 0` guard alone can't catch this
      });

      await expect(
        service.recordPayment("inv-wo", { amount: 50, method: "CASH" as any }, TEST_RECORDER),
      ).rejects.toThrow(BadRequestException);
      expect(prisma.invoicePayment.create).not.toHaveBeenCalled();
      expect(prisma.invoice.update).not.toHaveBeenCalled();
    });

    it("refuses a VOID invoice the same way", async () => {
      prisma.invoice.findUnique.mockResolvedValue({
        id: "inv-void-2",
        status: "VOID",
        total: 100,
        payments: [],
      });

      await expect(
        service.recordPayment("inv-void-2", { amount: 50, method: "CASH" as any }, TEST_RECORDER),
      ).rejects.toThrow(BadRequestException);
      expect(prisma.invoicePayment.create).not.toHaveBeenCalled();
    });
  });

  // ─── Cash-basis reporting on the settled (bank) date ────────────────────────

  describe("cash-basis reports use settledAt ?? paidAt", () => {
    const FROM = "2026-01-01";
    const TO = "2026-03-31";

    // The Prisma mock does not evaluate `where`, so apply the service's own filter
    // here: a regression back to a plain paidAt window flips these rows' membership.
    const matchesCondition = (value: any, cond: any): boolean => {
      if (cond === null) return value === null;
      if (cond instanceof Date) return value instanceof Date && +value === +cond;
      if (cond && typeof cond === "object") {
        if (cond.gte !== undefined && !(value && value >= cond.gte)) return false;
        if (cond.lte !== undefined && !(value && value <= cond.lte)) return false;
        // B421: RECEIVED_METHOD_FILTER is `{ not: "CREDIT_NOTE" }`.
        if (cond.not !== undefined && value === cond.not) return false;
        return true;
      }
      return value === cond;
    };
    const matchesWhere = (row: any, where: any): boolean =>
      Object.entries(where ?? {}).every(([key, cond]) => {
        if (key === "OR") return (cond as any[]).some((c) => matchesWhere(row, c));
        if (key === "AND") return (cond as any[]).every((c) => matchesWhere(row, c));
        return matchesCondition(row[key], cond);
      });

    const invoiceRel = {
      id: "inv-1",
      invoiceNumber: "INV-0001",
      customerId: "cust-1",
      customer: { id: "cust-1", businessName: "Acme" },
    };
    const payment = (over: Record<string, any>): Record<string, any> => ({
      status: "PAID",
      method: "CASH",
      settledAt: null,
      createdAt: new Date("2020-01-01T00:00:00Z"),
      invoice: invoiceRel,
      ...over,
    });

    // Bank date inside the window, instrument recorded before it.
    const SETTLED_IN = payment({
      id: "pay-settled-in",
      amount: 100,
      paidAt: new Date("2025-12-20T00:00:00Z"),
      settledAt: new Date("2026-02-15T00:00:00Z"),
    });
    // Instrument recorded inside the window, money landed before it.
    const SETTLED_OUT = payment({
      id: "pay-settled-out",
      amount: 200,
      paidAt: new Date("2026-02-10T00:00:00Z"),
      settledAt: new Date("2025-12-31T00:00:00Z"),
    });
    // Legacy row: no bank date recorded, so paidAt still decides.
    const LEGACY = payment({
      id: "pay-legacy",
      amount: 300,
      paidAt: new Date("2026-02-01T00:00:00Z"),
    });
    // Post-dated check: clears after the window closes.
    const POST_DATED = payment({
      id: "pay-post-dated",
      amount: 400,
      paidAt: new Date("2026-03-15T00:00:00Z"),
      settledAt: new Date("2026-08-01T00:00:00Z"),
    });
    const VOIDED = payment({
      id: "pay-void",
      amount: 500,
      status: "VOID",
      paidAt: new Date("2026-02-20T00:00:00Z"),
      settledAt: new Date("2026-02-20T00:00:00Z"),
    });

    const ALL = [SETTLED_IN, SETTLED_OUT, LEGACY, POST_DATED, VOIDED];

    beforeEach(() => {
      prisma.invoicePayment.findMany.mockImplementation(async (args: any) =>
        ALL.filter((p) => matchesWhere(p, args.where)),
      );
    });

    it("getCashFlow counts money in on the settled date, keeping legacy rows on paidAt", async () => {
      const result = await service.getCashFlow(FROM, TO);

      // SETTLED_IN (bank date inside) + LEGACY (no bank date, paidAt inside).
      expect(result.totalIn).toBe(400);
    });

    it("REG-B421: a CREDIT_NOTE application never increments totalIn; an ADVANCE application does", async () => {
      const CREDIT_NOTE_APPLIED = payment({
        id: "pay-credit-note",
        amount: 638,
        method: "CREDIT_NOTE",
        paidAt: new Date("2026-02-10T00:00:00Z"),
      });
      const ADVANCE_APPLIED = payment({
        id: "pay-advance",
        amount: 50,
        method: "ADVANCE",
        paidAt: new Date("2026-02-11T00:00:00Z"),
      });
      prisma.invoicePayment.findMany.mockImplementation(async (args: any) =>
        [...ALL, CREDIT_NOTE_APPLIED, ADVANCE_APPLIED].filter((p) => matchesWhere(p, args.where)),
      );

      const result = await service.getCashFlow(FROM, TO);

      // 400 (SETTLED_IN + LEGACY, as above) + 50 (ADVANCE) -- the 638
      // CREDIT_NOTE never lands in totalIn.
      expect(result.totalIn).toBe(450);
    });

    it("getPaymentsReceivedReport includes/excludes rows on the effective date", async () => {
      const result = await service.getPaymentsReceivedReport(FROM, TO);
      const ids = result.data.map((r) => r.id);

      expect(ids).toContain("pay-settled-in");
      expect(ids).toContain("pay-legacy");
      // Money landed before the window even though the instrument was recorded in it.
      expect(ids).not.toContain("pay-settled-out");
      // Post-dated check clears after the window closes.
      expect(ids).not.toContain("pay-post-dated");
      expect(ids).not.toContain("pay-void");
      expect(result.total).toBe(400);
    });

    it("REG-B421: getPaymentsReceivedReport excludes a CREDIT_NOTE row/total, keeps an ADVANCE one", async () => {
      const CREDIT_NOTE_APPLIED = payment({
        id: "pay-credit-note",
        amount: 638,
        method: "CREDIT_NOTE",
        paidAt: new Date("2026-02-10T00:00:00Z"),
      });
      const ADVANCE_APPLIED = payment({
        id: "pay-advance",
        amount: 50,
        method: "ADVANCE",
        paidAt: new Date("2026-02-11T00:00:00Z"),
      });
      prisma.invoicePayment.findMany.mockImplementation(async (args: any) =>
        [...ALL, CREDIT_NOTE_APPLIED, ADVANCE_APPLIED].filter((p) => matchesWhere(p, args.where)),
      );

      const result = await service.getPaymentsReceivedReport(FROM, TO);
      const ids = result.data.map((r) => r.id);

      expect(ids).not.toContain("pay-credit-note");
      expect(ids).toContain("pay-advance");
      // 400 (SETTLED_IN + LEGACY) + 50 (ADVANCE) -- the 638 CREDIT_NOTE never counts.
      expect(result.total).toBe(450);
    });

    it("getPaymentsReceivedReport renders settledAt when present and paidAt otherwise", async () => {
      const result = await service.getPaymentsReceivedReport(FROM, TO);
      const byId = Object.fromEntries(result.data.map((r) => [r.id, r]));

      expect(byId["pay-settled-in"].createdAt).toEqual(SETTLED_IN.settledAt);
      expect(byId["pay-legacy"].createdAt).toEqual(LEGACY.paidAt);
      // Rows come back newest-first on that same effective date.
      expect(result.data.map((r) => r.id)).toEqual(["pay-settled-in", "pay-legacy"]);
    });

    it("matches the old paidAt-only output while no bank dates are recorded anywhere", async () => {
      const legacyRows = ALL.map((p) => ({ ...p, settledAt: null }));
      prisma.invoicePayment.findMany.mockImplementation(async (args: any) =>
        legacyRows.filter((p) => matchesWhere(p, args.where)),
      );

      const result = await service.getPaymentsReceivedReport(FROM, TO);

      // Exactly the PAID rows whose paidAt falls in the window, newest first.
      expect(result.data.map((r) => r.id)).toEqual([
        "pay-post-dated",
        "pay-settled-out",
        "pay-legacy",
      ]);
      expect(result.data.map((r) => r.createdAt)).toEqual([
        POST_DATED.paidAt,
        SETTLED_OUT.paidAt,
        LEGACY.paidAt,
      ]);
    });
  });

  // ─── REG-B11 / T-B11s: dashboard "collected" figures must use the CONFIRMED ──
  // (PAID-only) basis, matching getCashFlow — never `status: { not: "VOID" }`,
  // which silently folds unconfirmed DRAFT payments into money already "in".
  //
  // Fixture: one invoice's payments are PAID $200 (confirmed/cleared) + DRAFT
  // $300 (recorded but not yet confirmed — e.g. a check that hasn't cleared).
  // getCashFlow already sums PAID-only and would report $200 here; these
  // dashboards must report the SAME $200, not $500 (PAID + DRAFT).
  //
  // The same fixture also drives the three reads whose PAYMENTS RELATION the
  // fix narrowed: getMobileDashboard's outstanding select, getFinanceDashboard's
  // AR-aging include, and getPeriodSummary's due include. On a $1,000 invoice the
  // confirmed basis leaves $800 still owed; a `not: "VOID"` relation would net the
  // DRAFT $300 out as well and under-report the balance as $500.
  //
  // NOTE: `getDashboard` (bookkeeping.controller.ts `GET /bookkeeping/dashboard`)
  // is a route alias with no logic of its own — it calls `getMobileDashboard()`
  // directly — so it is exercised transitively by the getMobileDashboard cases
  // below; there is no separate service-level `getDashboard` to test here.
  describe('REG-B11 — dashboard money reads use the CONFIRMED (PAID) basis, not "not: VOID"', () => {
    const NOW = new Date();
    // Simulated DB rows for the one invoice's payments. `paidAt` (not
    // `createdAt`) is the real collected-basis field the aggregates below
    // filter on (check-payments PR-2b/M2: settledAt ?? paidAt); `settledAt`
    // is omitted (legacy row) so the OR's paidAt branch is what matches.
    const FAKE_PAYMENTS = [
      { amount: 200, status: "PAID", method: "CASH", paidAt: NOW },
      { amount: 300, status: "DRAFT", method: "CASH", paidAt: NOW }, // must NOT count as collected
    ];
    // The unpaid invoice those payments sit on, and the balance it must still show.
    const INVOICE_TOTAL = 1000;
    const CONFIRMED_BALANCE = 800; // 1000 - 200 PAID; the not-VOID basis would say 500

    const matchesStatus = (value: string, cond: any): boolean => {
      if (cond === undefined) return true;
      if (typeof cond === "string") return value === cond;
      if (cond.equals !== undefined) return value === cond.equals;
      if (cond.not !== undefined) return value !== cond.not;
      if (cond.in !== undefined) return (cond.in as string[]).includes(value);
      return true;
    };
    const matchesCreatedAt = (value: Date, cond: any): boolean => {
      if (cond === undefined) return true;
      if (cond.gte !== undefined && value < cond.gte) return false;
      if (cond.lte !== undefined && value > cond.lte) return false;
      if (cond.lt !== undefined && value >= cond.lt) return false;
      return true;
    };
    // check-payments PR-2b (M2): the service now filters receipts through
    // `settledDateFilter` — `where: { OR: [{settledAt: <range>}, {settledAt:
    // null, paidAt: <range>}] }` — instead of a bare `where.createdAt` range.
    // A fixture row with no `settledAt` (the legacy-row convention every
    // FAKE_PAYMENTS entry uses) matches through the second OR branch, tested
    // against its `paidAt`.
    const matchesSettledDate = (
      payment: { paidAt: Date; settledAt?: Date | null },
      where: any,
    ): boolean => {
      const cond = where?.OR;
      if (cond !== undefined) {
        return (cond as any[]).some((branch) => {
          if (branch.settledAt === null) {
            return payment.settledAt == null && matchesCreatedAt(payment.paidAt, branch.paidAt);
          }
          return payment.settledAt != null && matchesCreatedAt(payment.settledAt, branch.settledAt);
        });
      }
      // Fallback for a reader that still filters on a plain paidAt/createdAt
      // range instead of settledDateFilter's OR shape.
      if (where?.paidAt !== undefined) return matchesCreatedAt(payment.paidAt, where.paidAt);
      if (where?.createdAt !== undefined) {
        return matchesCreatedAt((payment as any).createdAt ?? payment.paidAt, where.createdAt);
      }
      // Opus review of check-payments PR-2b: neither shape present — the
      // query under test dropped its date filter entirely. Silently
      // matching every row would hide that regression whenever every
      // fixture row happens to share one date; fail loudly instead.
      throw new Error(
        "matchesSettledDate: where clause has neither `OR` (settledDateFilter) nor a plain " +
          "paidAt/createdAt range — the query under test appears to have dropped its date filter",
      );
    };
    // Simulates the real DB: sums FAKE_PAYMENTS honoring whatever `where` the
    // service actually passes, so the assertion pins the resulting NUMBER —
    // not the shape of the query — the same way the cash-basis block above
    // simulates `findMany` filtering for getCashFlow.
    const simulateAggregate = (args: any) => {
      const where = args?.where ?? {};
      const sum = FAKE_PAYMENTS.filter(
        (p) =>
          matchesStatus(p.status, where.status) &&
          // B421: matchesStatus is really a generic Prisma string-filter
          // matcher (plain/equals/not/in) — reused here for `where.method`.
          matchesStatus(p.method, where.method) &&
          matchesSettledDate(p, where),
      ).reduce((s, p) => s + p.amount, 0);
      return { _sum: { amount: sum } };
    };

    // Simulates the invoice reads that carry the predicate on their PAYMENTS
    // RELATION rather than in an aggregate `where`: one unpaid invoice whose
    // payments array honors whatever `where` the service put on the relation.
    // The assertions then pin the resulting BALANCE, so reverting any of those
    // three relations to `not: "VOID"` drops it from $800 to $500.
    const simulateInvoiceFindMany = (args: any) => {
      const relation = args?.include?.payments ?? args?.select?.payments;
      const where = relation && typeof relation === "object" ? relation.where : undefined;
      const payments = FAKE_PAYMENTS.filter((p) => matchesStatus(p.status, where?.status));
      // dueDate null → the AR-aging "current" bucket.
      return [{ id: "inv-b11", total: INVOICE_TOTAL, dueDate: null, payments }];
    };

    beforeEach(() => {
      prisma.invoicePayment.aggregate.mockImplementation(async (args: any) =>
        simulateAggregate(args),
      );
      prisma.invoice.findMany.mockImplementation(async (args: any) =>
        simulateInvoiceFindMany(args),
      );
    });

    it("T-B11s: getMobileDashboard reports totalCollected of $200, not $500 (PAID + DRAFT)", async () => {
      const result = await service.getMobileDashboard();

      expect(result.totalCollected).toBe(200);
      // Pin P-a (B440): `revenue` is no longer `totalCollected` post-fix — its own
      // accrual-net-sales assertion now lives in REG-B440-mobile (T8) below.
    });

    it("REG-B421: totalCollected/paymentsThisWeek/getFinanceDashboard receipts exclude a CREDIT_NOTE, keep an ADVANCE", async () => {
      const withCreditAndAdvance = [
        ...FAKE_PAYMENTS,
        { amount: 638, status: "PAID", method: "CREDIT_NOTE", paidAt: NOW },
        { amount: 50, status: "PAID", method: "ADVANCE", paidAt: NOW },
      ];
      prisma.invoicePayment.aggregate.mockImplementation(async (args: any) => {
        const where = args?.where ?? {};
        const sum = withCreditAndAdvance
          .filter(
            (p) =>
              matchesStatus(p.status, where.status) &&
              matchesStatus(p.method, where.method) &&
              matchesSettledDate(p, where),
          )
          .reduce((s, p) => s + p.amount, 0);
        return { _sum: { amount: sum } };
      });

      // 200 (PAID CASH) + 50 (ADVANCE) = 250. The 638 CREDIT_NOTE and the 300
      // DRAFT never land in any of these three "money received" figures.
      const dashboard = await service.getMobileDashboard();
      expect(dashboard.totalCollected).toBe(250);
      // Pin P-b (B440): `revenue` is no longer `totalCollected` post-fix — its own
      // accrual-net-sales assertion now lives in REG-B440-finance (T9) below.

      const summary = await service.getSummary();
      expect(summary.paymentsThisWeek).toBe(250);

      const finance = await service.getFinanceDashboard();
      expect(finance.monthlySales.totalReceipts).toBe(250);
      expect(finance.summaryTable.today.receipts).toBe(250);
    });

    it("T-B11s: getFinanceDashboard's monthly receipts total $200, not $500 (PAID + DRAFT)", async () => {
      const result = await service.getFinanceDashboard();

      expect(result.monthlySales.totalReceipts).toBe(200);
    });

    it("T-B11s: getFinanceDashboard's summary-table 'today' receipts total $200, not $500 (PAID + DRAFT)", async () => {
      const result = await service.getFinanceDashboard();

      expect(result.summaryTable.today.receipts).toBe(200);
    });

    it("T-B11s: getMobileDashboard's totalOutstanding still owes the DRAFT $300 ($800, not $500)", async () => {
      const result = await service.getMobileDashboard();

      expect(result.totalOutstanding).toBe(CONFIRMED_BALANCE);
    });

    it("T-B11s: getFinanceDashboard's AR aging ages the full $800 balance, not $500", async () => {
      const result = await service.getFinanceDashboard();

      expect(result.arAging.total).toBe(CONFIRMED_BALANCE);
      expect(result.arAging.current).toBe(CONFIRMED_BALANCE);
    });

    it("T-B11s: getFinanceDashboard's summary-table 'today' due balance is $800, not $500", async () => {
      const result = await service.getFinanceDashboard();

      expect(result.summaryTable.today.due).toBe(CONFIRMED_BALANCE);
    });

    // ── check-payments PR-2b (M2): collected basis is settledAt ?? paidAt ────
    // Probe: revert any of the four receipts/totalCollected call sites in
    // this file back to a bare `where.createdAt`/`where.paidAt` range and
    // its matching test below goes red — the settled-outside-window row
    // would then be counted by its paidAt alone. All four sites
    // (getSummary.paymentsThisWeek, getMobileDashboard.totalCollected,
    // getFinanceDashboard's monthly bucket and summary-table period) are
    // covered, one test each, below.

    const mockSettledOutsideWindow = (amount: number) => {
      const future = new Date(NOW);
      future.setFullYear(future.getFullYear() + 1);
      const rows = [{ amount, status: "PAID", method: "CASH", paidAt: NOW, settledAt: future }];
      prisma.invoicePayment.aggregate.mockImplementation(async (args: any) => {
        const where = args?.where ?? {};
        const sum = rows
          .filter(
            (p) =>
              matchesStatus(p.status, where.status) &&
              matchesStatus(p.method, where.method) &&
              matchesSettledDate(p, where),
          )
          .reduce((s, p) => s + p.amount, 0);
        return { _sum: { amount: sum } };
      });
    };

    it("REG-M2-settled: getMobileDashboard.totalCollected excludes a payment settled outside the window, even though its paidAt falls inside it", async () => {
      mockSettledOutsideWindow(200);
      const dashboard = await service.getMobileDashboard();
      expect(dashboard.totalCollected).toBe(0);
    });

    it("REG-M2-settled: getSummary.paymentsThisWeek excludes a payment settled outside the window", async () => {
      mockSettledOutsideWindow(200);
      const summary = await service.getSummary();
      expect(summary.paymentsThisWeek).toBe(0);
    });

    it("REG-M2-settled: getFinanceDashboard's monthly-bucket receipts exclude a payment settled outside the window", async () => {
      mockSettledOutsideWindow(200);
      const result = await service.getFinanceDashboard();
      expect(result.monthlySales.totalReceipts).toBe(0);
    });

    it("REG-M2-settled: getFinanceDashboard's summary-table period receipts exclude a payment settled outside the window", async () => {
      mockSettledOutsideWindow(200);
      const result = await service.getFinanceDashboard();
      expect(result.summaryTable.today.receipts).toBe(0);
    });

    it("REG-M2-parity: a legacy payment with no settledAt is still counted off its paidAt (fixture parity)", async () => {
      // FAKE_PAYMENTS' $200 PAID/CASH row carries paidAt: NOW and no settledAt
      // (the beforeEach default) — this is the exact parity case M2 requires:
      // identical output to the pre-PR-2b paidAt-only basis.
      const dashboard = await service.getMobileDashboard();
      expect(dashboard.totalCollected).toBe(200);
    });

    it("REG-M2-cap: getFinanceDashboard's current-month bucket window is capped at now, not the month's last instant (Opus review of PR-2b)", async () => {
      const calls: any[] = [];
      prisma.invoicePayment.aggregate.mockImplementation(async (args: any) => {
        calls.push(args);
        return simulateAggregate(args);
      });

      await service.getFinanceDashboard();

      const nowInTest = new Date();
      // SA-906: the month starts at the tenant-calendar day stamp (UTC zone in this fixture), not the host clock
      const startOfThisMonth = new Date(
        Date.UTC(nowInTest.getUTCFullYear(), nowInTest.getUTCMonth(), 1),
      );
      const thisMonthCall = calls.find(
        (c) => c.where?.OR?.[0]?.settledAt?.gte?.getTime() === startOfThisMonth.getTime(),
      );
      expect(thisMonthCall).toBeDefined();
      const upperBound: Date = thisMonthCall.where.OR[0].settledAt.lte;
      expect(upperBound.getTime()).toBeLessThanOrEqual(nowInTest.getTime()); // SA-1057 F-5: capped at now, as on master
      // The uncapped month-end instant is always later than `now` (unless the
      // test happens to run in the month's final millisecond) — proves the
      // cap actually did something, not just that `lte` exists.
      const rawMonthEnd = new Date(
        Date.UTC(nowInTest.getUTCFullYear(), nowInTest.getUTCMonth() + 1, 1) - 1,
      );
      expect(upperBound.getTime()).not.toBe(rawMonthEnd.getTime());
    });

    // ── the sibling endpoints in this same file ──────────────────────────────
    // GET /bookkeeping/summary, the AR-aging report and the record-payment guard
    // compute the SAME money as the dashboards above, off the same fixture, and
    // the same operator reads them side by side (apps/web/lib/api/bookkeeping.ts,
    // apps/mobile/lib/api/admin.ts). A DRAFT payment must not make one of them
    // report money the others don't.

    it("T-B11s: getSummary reports paymentsThisWeek $200 / outstanding $800, agreeing with the dashboards", async () => {
      const result = await service.getSummary();

      // On the old `not: VOID` basis: $500 collected this week and $500
      // outstanding — while GET /bookkeeping/dashboard said $200 and $800 for the
      // same tenant, from the same rows.
      expect(result.paymentsThisWeek).toBe(200);
      expect(result.outstandingReceivables).toBe(CONFIRMED_BALANCE);
    });

    it("T-B11s: getArAgingInvoices ages the full $800 balance, not $500", async () => {
      const result = await service.getArAgingInvoices();

      // Same number getFinanceDashboard's AR-aging bucket reports above.
      expect(result.totals.total).toBe(CONFIRMED_BALANCE);
    });

    it("T-B11s: recordPayment sizes the remaining balance from CONFIRMED money only", async () => {
      const create = jest.fn();
      const update = jest.fn().mockResolvedValue({
        id: "inv-b11",
        status: "PARTIAL",
        customerId: "cust-1",
        issueDate: NOW,
        invoiceNumber: "INV-B11",
        total: INVOICE_TOTAL,
        customer: { id: "cust-1", businessName: "Acme" },
        order: null,
        payments: [],
      });
      prisma.tenantTransaction.mockImplementation(async (fn: any) =>
        fn({
          $executeRaw: jest.fn(), // SA-404f F1: lockInvoicesForPayment
          invoice: {
            findMany: jest.fn(async () => []),
            findUnique: jest.fn(async (args: any) => ({
              id: "inv-b11",
              total: INVOICE_TOTAL,
              payments: FAKE_PAYMENTS.filter((pay) =>
                matchesStatus(pay.status, args?.include?.payments?.where?.status),
              ),
            })),
            update,
          },
          invoicePayment: {
            create: create.mockResolvedValue({ id: "pay-x" }),
            findMany: jest.fn(async () => []),
          },
          auditLog: { create: jest.fn() },
        }),
      );

      // $700 fits inside the $800 genuinely still owed. On the old `not: VOID`
      // basis remaining was only $500 and this legitimate payment was rejected.
      await service.recordPayment("inv-b11", { amount: 700, method: "CASH" as any }, TEST_RECORDER);

      expect(create).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ amount: 700 }) }),
      );
      // $200 confirmed + $700 new = $900 < $1,000 ⇒ PARTIAL. The DRAFT $300 must
      // not let this write PAID off money nobody has (the lying-status class B74
      // fixes on the invoices side).
      expect(update).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ status: "PARTIAL" }) }),
      );
    });
  });

  // ─── getMobileDashboard (B440) ────────────────────────────────────────────
  // Own fixture (not REG-B11's $200/$300/$800 one) — isolates the accrual-net
  // revenue figure from the cash-basis totalCollected/totalOutstanding ones.

  // SA-814n / B288: cash out to suppliers = BillPayments that are not credit draws + SupplierCredit.amount on
  // receivedAt. A draw is the same dollars already counted when the credit was created.
  describe("getCashFlow — supplier cash out (SA-814n)", () => {
    const FROM = "2026-01-01";
    const TO = "2026-03-31";
    const inWindow = (d: Date, w: any) =>
      !w || ((w.gte === undefined || d >= w.gte) && (w.lte === undefined || d <= w.lte));
    const notMethod = (method: string, cond: any) => cond?.not === undefined || method !== cond.not;

    const billPay = (over: Record<string, any>) => ({
      id: "bp",
      amount: 0,
      method: "CHECK",
      paidAt: new Date("2026-02-10T00:00:00Z"),
      supplierCreditId: null,
      ...over,
    });
    const credit = (over: Record<string, any>) => ({
      id: "sc",
      amount: 0,
      method: "CHECK",
      receivedAt: new Date("2026-02-10T00:00:00Z"),
      ...over,
    });
    /** The mock does not evaluate `where`: apply the service's own window + method filter. */
    const stub = (payments: any[], credits: any[]) => {
      prisma.billPayment.findMany.mockImplementation(async ({ where }: any) =>
        payments.filter(
          (p) => inWindow(p.paidAt, where.paidAt) && notMethod(p.method, where.method),
        ),
      );
      (prisma.supplierCredit as any).findMany.mockImplementation(async ({ where }: any) =>
        credits.filter(
          (c) => inWindow(c.receivedAt, where.receivedAt) && notMethod(c.method, where.method),
        ),
      );
    };

    it("(a) $1,000 paid on a $600 bill ($600 payment + $400 credit), next bill draws $400 -> $1,000 out", async () => {
      stub(
        [
          billPay({ id: "bp-1", amount: 600 }),
          // The next bill's auto-applied draw of the $400 credit: not new money.
          billPay({
            id: "bp-draw",
            amount: 400,
            method: "CREDIT_NOTE",
            supplierCreditId: "sc-1",
            paidAt: new Date("2026-03-05T00:00:00Z"),
          }),
        ],
        [credit({ id: "sc-1", amount: 400 })],
      );

      const result = await service.getCashFlow(FROM, TO);

      expect(result.totalOut).toBe(1000); // not 1,400 (draw counted) and not 600 (credit missed)
      // The credit counts the day the cash left; the later draw adds nothing in ANY window.
      expect((await service.getCashFlow("2026-02-01", "2026-02-28")).totalOut).toBe(1000);
      expect((await service.getCashFlow("2026-03-01", "2026-03-31")).totalOut).toBe(0);
    });

    it("(b) moving a $200 payment to credit leaves cash out unchanged, in the same period", async () => {
      const before = [
        billPay({ id: "bp-1", amount: 200, paidAt: new Date("2026-02-10T00:00:00Z") }),
      ];
      stub(before, []);
      const was = (await service.getCashFlow(FROM, TO)).totalOut;

      // After the move: the payment row is gone, a $200 credit is dated at the ORIGINAL payment.
      stub([], [credit({ id: "sc-1", amount: 200, receivedAt: new Date("2026-02-10T00:00:00Z") })]);
      const now = (await service.getCashFlow(FROM, TO)).totalOut;

      expect(was).toBe(200);
      expect(now).toBe(200);
      // And in a window that excludes that day, neither version counts it.
      const later = await service.getCashFlow("2026-03-01", TO);
      expect(later.totalOut).toBe(0);
    });

    it("(c) a CREDIT_NOTE draw alone adds nothing", async () => {
      stub(
        [billPay({ id: "bp-draw", amount: 400, method: "CREDIT_NOTE", supplierCreditId: "sc-0" })],
        [],
      );

      const result = await service.getCashFlow(FROM, TO);

      expect(result.totalOut).toBe(0);
    });

    it("keeps payments on VOID bills counted (the cash left) and excludes a credit outside the window", async () => {
      stub(
        [billPay({ id: "bp-void", amount: 75 })],
        [credit({ id: "sc-old", amount: 500, receivedAt: new Date("2025-11-01T00:00:00Z") })],
      );

      const result = await service.getCashFlow(FROM, TO);

      expect(result.totalOut).toBe(75);
      const where = prisma.billPayment.findMany.mock.calls[0][0].where;
      expect(where).not.toHaveProperty("vendorBill");
    });
  });

  describe("getMobileDashboard (B440)", () => {
    it("REG-B440-mobile: revenue is accrual net sales, not totalCollected; netIncome subtracts badDebtExpense", async () => {
      prisma.invoice.aggregate.mockResolvedValue({ _sum: { total: 500, taxAmount: 0 } });
      prisma.creditNote.aggregate.mockResolvedValue({ _sum: { amount: 200 } });
      prisma.return.aggregate.mockResolvedValue({ _sum: { refundAmount: 50 } });
      prisma.invoicePayment.aggregate.mockResolvedValue({ _sum: { amount: 100 } });
      prisma.expense.aggregate.mockResolvedValue({ _sum: { amount: 40 } });
      prisma.invoice.findMany.mockImplementation((args: any) => {
        if (args?.where?.writtenOffAt) {
          // balance 300: cash 150 + credit-note-applied 50, same as REG-B456-basis.
          return Promise.resolve([
            {
              total: 500,
              payments: [
                { amount: 150, status: "PAID" },
                { amount: 50, status: "PAID" },
              ],
            },
          ]);
        }
        return Promise.resolve([]); // outstanding receivables: none
      });

      const result = await service.getMobileDashboard();

      expect(result.revenue).toBe(250);
      expect(result.totalCollected).toBe(100);
      expect(result.revenue).not.toBe(result.totalCollected);
      expect(result.netIncome).toBe(250 - 40 - 300);
    });
  });

  // ─── getFinanceDashboard (B440) ───────────────────────────────────────────

  describe("getFinanceDashboard (B440)", () => {
    it("REG-B440-finance: every sales figure (monthly buckets + summaryTable periods) is the accrual net-sales figure, not the inline gross aggregate", async () => {
      // Harness note (build-plan.md): the 12-month + 5-period-summary calls
      // need a CONSTANT mockResolvedValue (not Once) — every bucket shares
      // this one net-sales fixture (500/200/50 -> net 250).
      prisma.invoice.aggregate.mockResolvedValue({ _sum: { total: 500, taxAmount: 0 } });
      prisma.creditNote.aggregate.mockResolvedValue({ _sum: { amount: 200 } });
      prisma.return.aggregate.mockResolvedValue({ _sum: { refundAmount: 50 } });
      prisma.invoicePayment.aggregate.mockResolvedValue({ _sum: { amount: 0 } });
      prisma.expense.aggregate.mockResolvedValue({ _sum: { amount: 0 } });
      prisma.expense.findMany.mockResolvedValue([]);
      prisma.invoice.findMany.mockResolvedValue([]); // AR aging / due balances: none

      const result = await service.getFinanceDashboard();

      for (const m of result.monthlySales.data) {
        expect(m.sales).toBe(250);
      }
      expect(result.monthlySales.totalSales).toBe(250 * 12);
      for (const period of ["today", "thisWeek", "thisMonth", "thisQuarter", "thisYear"] as const) {
        expect(result.summaryTable[period].sales).toBe(250);
      }
    });
  });

  // ─── getSalesByCustomer (B440) ────────────────────────────────────────────

  describe("getSalesByCustomer (B440)", () => {
    it("REG-B440-bycustomer: salesAmount is the accrual net (gross - creditNotes - externalRefunds) per customer -- a CN-only customer nets negative, never clamped to 0", async () => {
      // Own fixture: a normal customer (gross 500/CN 200/refund 50 -> net 250,
      // same sentinels as REG-B440-net) and a CN-only customer (gross 0, CN
      // 200, no invoices of its own -> net -200).
      prisma.invoice.groupBy.mockResolvedValue([
        { customerId: "c1", _sum: { total: 500, taxAmount: 0 } },
      ]);
      prisma.creditNote.groupBy.mockResolvedValue([
        { customerId: "c1", _sum: { amount: 200 } },
        { customerId: "c2", _sum: { amount: 200 } },
      ]);
      prisma.return.groupBy.mockResolvedValue([{ customerId: "c1", _sum: { refundAmount: 50 } }]);
      // Defensive: some FIX3 shapes may still read per-invoice rows for
      // invoiceCount/businessName rather than a separate customer lookup.
      prisma.invoice.findMany.mockResolvedValue([
        { customerId: "c1", total: 500, customer: { id: "c1", businessName: "Acme" } },
      ]);
      prisma.customer.findMany.mockResolvedValue([
        { id: "c1", businessName: "Acme" },
        { id: "c2", businessName: "Beta Co" },
      ]);

      const result = await service.getSalesByCustomer("2026-06-01", "2026-06-30");

      const byId = Object.fromEntries(result.data.map((r: any) => [r.customerId, r.salesAmount]));
      expect(byId["c1"]).toBe(250);
      expect(byId["c2"]).toBe(-200);
    });
  });

  // ─── IF-3c PR 23b: opening-balance invoices are receivables, not sales ──────

  describe("IF-3c opening-balance invoices", () => {
    const lastWhere = () => prisma.invoice.findMany.mock.calls.at(-1)![0].where;

    it("sales by customer, sales by item, sales by driver and time to get paid ask for unmarked invoices only", async () => {
      prisma.invoice.findMany.mockResolvedValue([]);
      prisma.invoice.groupBy.mockResolvedValue([]);
      prisma.creditNote.groupBy.mockResolvedValue([]);
      prisma.return.groupBy.mockResolvedValue([]);
      prisma.customer.findMany.mockResolvedValue([]);
      await service.getSalesByCustomer("2026-06-01", "2026-06-30");
      expect(lastWhere().legacyDocumentId).toBeNull();
      await service.getSalesByItem("2026-06-01", "2026-06-30");
      expect(lastWhere().legacyDocumentId).toBeNull();
      await service.getSalesByDriver("2026-06-01", "2026-06-30");
      expect(lastWhere().legacyDocumentId).toBeNull();
      await service.getTimeToGetPaid("2026-06-01", "2026-06-30");
      expect(lastWhere().legacyDocumentId).toBeNull();
    });

    it("the receivable summary and the customer balances keep marked invoices (no predicate)", async () => {
      prisma.invoice.findMany.mockResolvedValue([]);
      prisma.customer.findMany.mockResolvedValue([]);
      await service.getReceivableSummary("2026-06-01", "2026-06-30");
      expect(JSON.stringify(lastWhere())).not.toContain("legacyDocumentId");
      await service.getCustomerBalanceSummary();
      expect(JSON.stringify(lastWhere())).not.toContain("legacyDocumentId");
    });
  });

  // ─── getProfitAndLoss ───────────────────────────────────────────────────────

  describe("getProfitAndLoss", () => {
    const D = (n: number | string) => new Prisma.Decimal(n);

    it("REG-B440-pnl: estimates COGS from the same accrual invoice set as revenue (issueDate, ACCRUAL_REVENUE_STATUSES) -- never PAID/paidAt", async () => {
      // B440: gross 500, CN 200, external refund 50 -> revenue (net) 250 —
      // same fixture as REG-B440-net / REG-B440-summary.
      prisma.invoice.aggregate.mockResolvedValue({ _sum: { total: 500, taxAmount: 0 } });
      prisma.creditNote.aggregate.mockResolvedValue({ _sum: { amount: 200 } });
      prisma.return.aggregate.mockResolvedValue({ _sum: { refundAmount: 50 } });
      prisma.invoice.findMany.mockResolvedValue([
        {
          issueDate: new Date("2026-06-05"),
          paidAt: new Date("2026-06-20"),
          items: [
            {
              productId: "p1",
              qty: D(5),
              subtotal: D(100),
              product: { name: "Flour", isTobacco: false },
            },
          ],
        },
      ]);
      prisma.stockMovement.findMany.mockResolvedValue([
        { productId: "p1", effectiveAt: new Date("2026-06-01"), avgCostAfter: D(2) },
      ]);
      prisma.expense.findMany.mockResolvedValue([{ amount: 100, category: { name: "Rent" } }]);

      const result = await service.getProfitAndLoss("2026-06-01", "2026-06-30");

      expect(result.revenue).toBe(250); // net, not gross 500 (this fixture has no WRITTEN_OFF invoice, so badDebtExpense is 0 here — see REG-B456-baddebt)
      expect(result.cogs).toBe(10); // 5 × 2.00
      expect(result.grossProfit).toBe(240); // 250 - 10
      expect(result.operatingExpenses).toBe(100);
      expect(result.netProfit).toBe(140); // 240 - 100
      expect(result.expensesByCategory).toEqual({ Rent: 100 });

      // This INVERTS the pre-B440 pin: the COGS fetch now shares revenue's
      // accrual basis (issueDate/ACCRUAL_REVENUE_STATUSES), never PAID/paidAt.
      const cogsFetch = prisma.invoice.findMany.mock.calls[0][0];
      expect(cogsFetch.where.status).toEqual(ACCRUAL_REVENUE_STATUSES);
      expect(cogsFetch.where.issueDate).toEqual({
        gte: new Date("2026-06-01"),
        lte: expect.any(Date),
      });
      expect(cogsFetch.where.paidAt).toBeUndefined();
      expect(prisma.invoiceItem.findMany).not.toHaveBeenCalled();
    });

    it("W-1483 P5: COGS = estimate + the signed landed-cost true-up, reported on its own field; window = invoice issueDate window", async () => {
      prisma.invoice.findMany.mockResolvedValue([]);
      prisma.purchaseOrderChargePosting.findMany.mockResolvedValue([
        { toCogs: D("72.00") },
        { toCogs: D("-10.00") },
      ]);

      const result = await service.getProfitAndLoss("2026-06-01", "2026-06-30");

      expect(result.landedCostTrueUp).toBe(62);
      expect(result.cogs).toBe(62);
      expect(result.grossProfit).toBe(result.revenue - 62);
      const where = prisma.purchaseOrderChargePosting.findMany.mock.calls[0][0].where;
      expect(where.effectiveAt).toEqual({ gte: result.period.from, lte: result.period.to });
      expect(where.product).toBeUndefined(); // accounting reads: no tobacco exclusion
    });

    it("T1 (R-3231): a non-zero estimate plus the true-up: 6 invoiced at 50 and toCogs 72 -> COGS 372.00, true-up 72.00 (wrong: 300.00 or 72.00)", async () => {
      prisma.invoice.findMany.mockResolvedValue([
        {
          issueDate: new Date("2026-06-05"),
          items: [
            {
              productId: "p1",
              qty: D(6),
              subtotal: D(600),
              product: { name: "Flour", isTobacco: false },
            },
          ],
        },
      ]);
      prisma.stockMovement.findMany.mockResolvedValue([
        { productId: "p1", effectiveAt: new Date("2026-06-01"), avgCostAfter: D(50) },
      ]);
      prisma.purchaseOrderChargePosting.findMany.mockResolvedValue([{ toCogs: D("72.00") }]);

      const result = await service.getProfitAndLoss("2026-06-01", "2026-06-30");

      expect(result.landedCostTrueUp).toBe(72);
      expect(result.cogs).toBe(372);
    });

    it("W-1483 P5: with no postings the true-up is 0 and cogs is unchanged", async () => {
      prisma.invoice.findMany.mockResolvedValue([]);
      const result = await service.getProfitAndLoss("2026-06-01", "2026-06-30");
      expect(result.landedCostTrueUp).toBe(0);
      expect(result.cogs).toBe(0);
    });

    it("REG-B456-baddebt: netProfit subtracts badDebtExpense (a WRITTEN_OFF invoice's unpaid balance at write-off); revenue is unaffected by it", async () => {
      prisma.invoice.aggregate.mockResolvedValue({ _sum: { total: 500, taxAmount: 0 } });
      prisma.creditNote.aggregate.mockResolvedValue({ _sum: { amount: 200 } });
      prisma.return.aggregate.mockResolvedValue({ _sum: { refundAmount: 50 } });
      // T5's COGS fixture (10) is replaced with 0 here (no items) to isolate the
      // bad-debt term; a WRITTEN_OFF invoice — issued outside the report window,
      // written off inside it — must be picked up by the badDebtExpense query
      // (which keys on writtenOffAt, never issueDate) but NOT by the COGS query
      // (which keys on issueDate, so it correctly excludes this invoice).
      const writtenOffInvoice = {
        total: 500,
        payments: [
          { amount: 150, status: "PAID" },
          { amount: 50, status: "PAID" },
        ], // cash 150 + credit-note-applied 50 -> balance 300
      };
      prisma.invoice.findMany.mockImplementation((args: any) => {
        if (args?.where?.writtenOffAt) return Promise.resolve([writtenOffInvoice]);
        return Promise.resolve([]); // accrual COGS set: empty -> cogs 0
      });
      prisma.expense.findMany.mockResolvedValue([{ amount: 40, category: { name: "Rent" } }]);

      const result = await service.getProfitAndLoss("2026-06-01", "2026-06-30");

      expect(result.revenue).toBe(250); // unaffected by the bad-debt mock
      expect(result.badDebtExpense).toBe(300);
      expect(result.netProfit).toBe(-90); // 250 − 0(cogs) − 40(opEx) − 300(badDebt)
    });

    it("costs each line at the invoice's ISSUE date, even when paid later", async () => {
      prisma.invoice.aggregate.mockResolvedValue({ _sum: { total: 100 } });
      // Issued in May (before the report window), paid in June (inside it).
      prisma.invoice.findMany.mockResolvedValue([
        {
          issueDate: new Date("2026-05-15"),
          paidAt: new Date("2026-06-20"),
          items: [
            {
              productId: "p1",
              qty: D(4),
              subtotal: D(100),
              product: { name: "Flour", isTobacco: false },
            },
          ],
        },
      ]);
      // Average cost was 2.00 in May, 3.00 from June 1 — the sale costs at 2.00.
      prisma.stockMovement.findMany.mockResolvedValue([
        { productId: "p1", effectiveAt: new Date("2026-05-01"), avgCostAfter: D(2) },
        { productId: "p1", effectiveAt: new Date("2026-06-01"), avgCostAfter: D(3) },
      ]);

      const result = await service.getProfitAndLoss("2026-06-01", "2026-06-30");

      expect(result.cogs).toBe(8); // 4 × 2.00 at issue time, NOT 12 at pay time
    });

    it("rounds COGS to cents (money discipline)", async () => {
      prisma.invoice.aggregate.mockResolvedValue({ _sum: { total: 10 } });
      prisma.invoice.findMany.mockResolvedValue([
        {
          issueDate: new Date("2026-06-05"),
          paidAt: new Date("2026-06-06"),
          items: [
            {
              productId: "p1",
              qty: D(3),
              subtotal: D(10),
              product: { name: "Flour", isTobacco: false },
            },
          ],
        },
      ]);
      prisma.stockMovement.findMany.mockResolvedValue([
        { productId: "p1", effectiveAt: new Date("2026-06-01"), avgCostAfter: D(0.335) },
      ]);

      const result = await service.getProfitAndLoss("2026-06-01", "2026-06-30");

      expect(result.cogs).toBe(1.01); // 3 × 0.335 = 1.005 → cents
    });
  });

  // ─── getBadDebtsReport ────────────────────────────────────────────────────

  describe("getBadDebtsReport", () => {
    it("REG-B456-report: .expense equals the P&L's badDebtExpense for the same window -- both derive from the same fetchBadDebtExpense amount; .total stays the GROSS balance sum the web footer displays (Fable review of #791)", async () => {
      const writtenOffInvoice = {
        id: "inv-wo-1",
        invoiceNumber: "INV-WO-1",
        customer: { id: "cust-1", businessName: "Acme" },
        issueDate: new Date("2026-01-01"),
        dueDate: null,
        writtenOffAt: new Date("2026-06-15"),
        writeOffReason: "uncollectible",
        total: 500,
        // taxAmount 50 makes the pre-tax `expense` (270) diverge from the
        // gross `total` (300) -- proves the two fields are genuinely split,
        // not coincidentally equal.
        taxAmount: 50,
        payments: [
          { amount: 150, status: "PAID" },
          { amount: 50, status: "PAID" },
        ], // cash 150 + credit-note-applied 50 -> balance 300
      };
      prisma.invoice.aggregate.mockResolvedValue({ _sum: { total: 0, taxAmount: 0 } });
      prisma.creditNote.aggregate.mockResolvedValue({ _sum: { amount: 0 } });
      prisma.return.aggregate.mockResolvedValue({ _sum: { refundAmount: 0 } });
      prisma.invoice.findMany.mockResolvedValue([writtenOffInvoice]);
      prisma.expense.findMany.mockResolvedValue([]);

      const report = await service.getBadDebtsReport();
      const pnl = await service.getProfitAndLoss("2026-06-01", "2026-06-30");

      expect(report.total).toBe(300);
      expect(report.expense).toBe(270);
      expect(pnl.badDebtExpense).toBe(270);
      expect(report.expense).toBe(pnl.badDebtExpense);
      expect(report.total).not.toBe(report.expense);
    });

    it("T5 getBadDebtsReport carries periodTotals", async () => {
      prisma.invoice.aggregate.mockResolvedValue({ _sum: { total: 0, taxAmount: 0 } });
      prisma.creditNote.aggregate.mockResolvedValue({ _sum: { amount: 0 } });
      prisma.return.aggregate.mockResolvedValue({ _sum: { refundAmount: 0 } });
      prisma.expense.findMany.mockResolvedValue([]);
      prisma.invoice.findMany.mockResolvedValue([
        {
          id: "inv-wo-2",
          invoiceNumber: "INV-WO-2",
          customer: { id: "cust-1", businessName: "Acme" },
          issueDate: new Date("2026-01-01"),
          dueDate: null,
          writtenOffAt: new Date("2026-06-15"),
          writeOffReason: null,
          total: 500,
          taxAmount: 50,
          payments: [{ amount: 200, status: "PAID" }],
        },
      ]);

      const report: any = await service.getBadDebtsReport();

      expect(report.periodTotals).toEqual({
        writtenOff: 300,
        reinstated: 0,
        net: 300,
        preTax: 270,
        salesTax: 30,
      });
      expect(report.expense).toBe(report.periodTotals.preTax);
    });
  });

  // ─── extractExpenseItems (AI receipt extraction) ──────────────────────────

  describe("ensureInventoryPurchaseCategory with a custom 'Inventory Purchase' (W-1894)", () => {
    it("reuses the business's own same-name category and never creates a second one", async () => {
      prisma.expenseCategory.findFirst
        .mockResolvedValueOnce(null) // no INVENTORY_PURCHASE code row
        .mockResolvedValueOnce({ id: "custom-ip", code: "OWN_INVENTORY" });
      await expect(service.ensureInventoryPurchaseCategory()).resolves.toBeUndefined();
      expect(prisma.expenseCategory.create).not.toHaveBeenCalled();
      expect(prisma.expenseCategory.createMany).not.toHaveBeenCalled();
    });
  });

  describe("createExpense — references stay inside the tenant (R5-5)", () => {
    it("rejects a reference from another business (no expense written)", async () => {
      prisma.expenseCategory.findMany.mockResolvedValue([]); // not this tenant's, not global
      await expect(
        service.createExpense(
          { date: new Date("2026-09-01T00:00:00Z"), amount: 5, categoryId: "other-biz-cat" },
          "u1",
        ),
      ).rejects.toThrow(/not found/i);
      expect(prisma.expense.create).not.toHaveBeenCalled();
    });

    it("rejects a supplier and a customer from another business", async () => {
      prisma.supplier.findMany.mockResolvedValue([]);
      prisma.customer.findMany.mockResolvedValue([]);
      await expect(
        service.createExpense(
          { date: new Date("2026-09-01T00:00:00Z"), amount: 5, supplierId: "other-sup" },
          "u1",
        ),
      ).rejects.toThrow(/not found/i);
      await expect(
        service.createExpense(
          { date: new Date("2026-09-01T00:00:00Z"), amount: 5, customerId: "other-cust" },
          "u1",
        ),
      ).rejects.toThrow(/not found/i);
      expect(prisma.expense.create).not.toHaveBeenCalled();
    });

    it("accepts a global category (tenant-less) alongside the tenant's own", async () => {
      prisma.expenseCategory.findMany.mockResolvedValue([{ id: "cat-global" }]);
      prisma.expense.create.mockResolvedValue({ id: "exp-new", categoryId: "cat-global" });
      await service.createExpense(
        { date: new Date("2026-09-01T00:00:00Z"), amount: 5, categoryId: "cat-global" },
        "u1",
      );
      const where = prisma.expenseCategory.findMany.mock.calls[0][0].where;
      expect(where.OR).toEqual([{ tenantId: "test-tenant" }, { tenantId: null }]);
      expect(prisma.expense.create).toHaveBeenCalledTimes(1);
    });

    it("updateExpense rejects a reference from another business", async () => {
      prisma.expense.findFirst.mockResolvedValue({
        id: "e1",
        status: "DRAFT",
        receivedAt: null,
        paidAt: null,
        vendorBillId: null,
      });
      prisma.expenseCategory.findMany.mockResolvedValue([]);
      await expect(service.updateExpense("e1", { categoryId: "other-biz-cat" })).rejects.toThrow(
        /not found/i,
      );
      expect(prisma.expense.update).not.toHaveBeenCalled();
    });
  });

  describe("createExpense — nested line items carry the tenant (T6)", () => {
    // Nested creates bypass the forTenant() extension, so an itemized expense's ExpenseLineItem rows
    // must be stamped IN the nested literal. Unstamped they were written with a NULL tenantId (and
    // would be refused outright once the tenantId NOT NULL guard lands).
    it("stamps every nested ExpenseLineItem with the ambient tenant id", async () => {
      prisma.expense.create.mockResolvedValue({ id: "exp-new" });
      await service.createExpense(
        {
          date: new Date("2026-09-01T00:00:00Z"),
          amount: 0,
          isItemized: true,
          lineItems: [
            { account: "Supplies", amount: 5 },
            { account: "Fuel", amount: 7, notes: "n" },
          ],
        },
        "u1",
      );
      const created = prisma.expense.create.mock.calls[0][0].data.lineItems.create;
      expect(created).toHaveLength(2);
      for (const li of created) expect(li.tenantId).toBe("test-tenant");
    });
  });

  describe("createExpense — B781: the computed amount is rounded to the cent", () => {
    it("a mileage expense's distance x rate is cent-exact, not a float artifact", async () => {
      // 3 x 0.335 === 1.0050000000000001 in plain JS float multiplication — a
      // real-world sub-cent mileage rate (33.5c/mile).
      prisma.mileageRate.findFirst.mockResolvedValue({ ratePerUnit: 0.335 });
      prisma.expense.create.mockResolvedValue({ id: "exp-mileage" });

      await service.createExpense(
        {
          date: new Date("2026-09-01T00:00:00Z"),
          isMileage: true,
          distance: 3,
          mileageUnit: "MILE",
        },
        "u1",
      );

      const data = prisma.expense.create.mock.calls[0][0].data;
      expect(data.amount).toBe(1.01);
      expect(data.amount).not.toBe(1.0050000000000001);
    });

    it("an itemized expense's line-item sum is cent-exact, not a float artifact", async () => {
      prisma.expense.create.mockResolvedValue({ id: "exp-itemized" });

      await service.createExpense(
        {
          date: new Date("2026-09-01T00:00:00Z"),
          isItemized: true,
          lineItems: [
            { account: "Supplies", amount: 0.1 },
            { account: "Fuel", amount: 0.2 },
          ],
        },
        "u1",
      );

      const data = prisma.expense.create.mock.calls[0][0].data;
      expect(data.amount).toBe(0.3);
      expect(data.amount).not.toBe(0.30000000000000004);
    });

    it("a mileage expense with a CLIENT-supplied rate snapshot is still rounded (the auto-lookup branch never runs for it)", async () => {
      // The web mileage form always sends mileageRateSnapshot, so `!rateSnapshot`
      // is false and the auto-lookup branch above is skipped entirely — the
      // unrounded distance*rate arrives here as a plain `amount` passthrough.
      prisma.expense.create.mockResolvedValue({ id: "exp-mileage-snapshot" });

      await service.createExpense(
        {
          date: new Date("2026-09-01T00:00:00Z"),
          isMileage: true,
          distance: 3,
          mileageUnit: "MILE",
          mileageRateSnapshot: 0.335,
          amount: 3 * 0.335,
        },
        "u1",
      );

      const data = prisma.expense.create.mock.calls[0][0].data;
      expect(data.amount).toBe(1.01);
      expect(data.amount).not.toBe(1.0050000000000001);
    });

    it("a plain (non-mileage, non-itemized) expense's amount is still rounded", async () => {
      prisma.expense.create.mockResolvedValue({ id: "exp-plain" });

      await service.createExpense(
        { date: new Date("2026-09-01T00:00:00Z"), amount: 0.1 + 0.2 },
        "u1",
      );

      const data = prisma.expense.create.mock.calls[0][0].data;
      expect(data.amount).toBe(0.3);
      expect(data.amount).not.toBe(0.30000000000000004);
    });

    it("each itemized line is rounded on write, so the stored lines always sum to the header total", async () => {
      // 0.005 + 0.005: each line rounds independently to 0.01, header is their
      // sum (0.02) — never a raw-float sum that could drift from the lines.
      prisma.expense.create.mockResolvedValue({ id: "exp-itemized-lines" });

      await service.createExpense(
        {
          date: new Date("2026-09-01T00:00:00Z"),
          isItemized: true,
          lineItems: [
            { account: "Supplies", amount: 0.005 },
            { account: "Fuel", amount: 0.005 },
          ],
        },
        "u1",
      );

      const data = prisma.expense.create.mock.calls[0][0].data;
      const created = data.lineItems.create;
      expect(created.map((li: any) => li.amount)).toEqual([0.01, 0.01]);
      expect(data.amount).toBe(0.02);
    });
  });

  describe("updateExpense — SA-121: dto.amount is rounded to the cent", () => {
    it("a float-artifact amount (0.1 + 0.2) is stored cent-exact, not 0.30000000000000004", async () => {
      prisma.expense.findFirst.mockResolvedValue({
        id: "exp-1",
        status: "PENDING",
        receivedAt: null,
        paidAt: null,
      });
      prisma.expense.update.mockResolvedValue({ id: "exp-1" });

      await service.updateExpense("exp-1", { amount: 0.1 + 0.2 });

      const data = prisma.expense.update.mock.calls[0][0].data;
      expect(data.amount).toBe(0.3);
      expect(data.amount).not.toBe(0.30000000000000004);
    });

    it("row 591 sibling: a null amount keeps the stored amount (never an expense of $0)", async () => {
      prisma.expense.findFirst.mockResolvedValue({
        id: "exp-1",
        status: "PENDING",
        receivedAt: null,
        paidAt: null,
      });
      prisma.expense.update.mockResolvedValue({ id: "exp-1" });

      await service.updateExpense("exp-1", { amount: null, notes: "n" });

      const data = prisma.expense.update.mock.calls[0][0].data;
      expect(data).not.toHaveProperty("amount"); // a direct read wrote roundMoney(null) = 0
      expect(data.notes).toBe("n");
    });
  });

  describe("extractExpenseItems", () => {
    const RECEIPT_MODEL = "claude-sonnet-5-5"; // SA-1035 M-R5 / SA-1102: the receipt task's fallback (no picker)

    /** `createMockPrisma` predates ExpenseLineItem — graft it onto the object forTenant() returns. */
    const graftExpenseLineItem = () => {
      const model = {
        deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
        createMany: jest.fn().mockResolvedValue({ count: 1 }),
        findMany: jest.fn().mockResolvedValue([]),
      };
      (prisma as any).expenseLineItem = model;
      (prisma.forTenant() as any).expenseLineItem = model;
      return model;
    };

    beforeEach(() => {
      graftExpenseLineItem();
      prisma.expense.findFirst.mockResolvedValue({
        id: "exp-1",
        receiptKey: "expenses/exp-1/receipt.jpg",
        receiptMimeType: "image/jpeg",
        description: null,
      });
      prisma.expense.update.mockResolvedValue({ id: "exp-1", isItemized: true });
    });

    it("records a tenant-tagged AiUsageEvent with the response's token counts", async () => {
      mockAnthropicCreate.mockResolvedValue({
        content: [
          {
            type: "text",
            text: JSON.stringify({
              vendor: "Acme",
              total: 12,
              items: [{ description: "Widget", qty: 1, unitCost: 12, amount: 12 }],
            }),
          },
        ],
        usage: { input_tokens: 555, output_tokens: 66 },
      });

      await service.extractExpenseItems("exp-1");

      expect(mockAnthropicCreate.mock.calls[0][0].model).toBe(RECEIPT_MODEL); // M-R5: the call itself
      expect(recordAiUsage).toHaveBeenCalledWith({
        tenantId: "test-tenant",
        feature: "ocr.expense_receipt",
        model: RECEIPT_MODEL,
        inputTokens: 555,
        outputTokens: 66,
      });
    });

    it("reads the text block when the response starts with a thinking block (Opus 5.5 always thinks)", async () => {
      mockAnthropicCreate.mockResolvedValue({
        content: [
          { type: "thinking", thinking: "" },
          {
            type: "text",
            text: JSON.stringify({
              vendor: "Acme",
              total: 12,
              items: [{ description: "Widget", qty: 1, unitCost: 12, amount: 12 }],
            }),
          },
        ],
        usage: { input_tokens: 5, output_tokens: 6 },
      });
      await service.extractExpenseItems("exp-1");
      const lines = (prisma.forTenant() as any).expenseLineItem.createMany;
      expect(lines).toHaveBeenCalledTimes(1);
      expect(lines.mock.calls[0][0].data).toHaveLength(1);
    });

    it("a response with a thinking block and no text block is refused, not read as an empty receipt", async () => {
      mockAnthropicCreate.mockResolvedValue({
        content: [{ type: "thinking", thinking: "" }],
        usage: { input_tokens: 5, output_tokens: 6 },
      });
      await expect(service.extractExpenseItems("exp-1")).rejects.toThrow(/Could not parse receipt/);
    });

    it("leaves headroom for thinking in max_tokens (the receipt keeps the model's default effort)", async () => {
      mockAnthropicCreate.mockResolvedValue({
        content: [{ type: "text", text: JSON.stringify({ items: [] }) }],
        usage: { input_tokens: 1, output_tokens: 1 },
      });
      await service.extractExpenseItems("exp-1");
      const req = mockAnthropicCreate.mock.calls[0][0];
      expect(req.max_tokens).toBe(8192);
      expect(req.output_config).toBeUndefined();
    });

    it("records a failed AiUsageEvent and rethrows when the Anthropic call errors", async () => {
      mockAnthropicCreate.mockRejectedValue(new Error("overloaded"));

      await expect(service.extractExpenseItems("exp-1")).rejects.toThrow("overloaded");
      expect(recordAiUsage).toHaveBeenCalledWith(
        expect.objectContaining({ feature: "ocr.expense_receipt", success: false }),
      );
    });

    it("F-1102-T: RouteFlow's key refused (401/403) on a receipt scan is 503 AI_UNAVAILABLE, never a raw 500", async () => {
      for (const status of [401, 403]) {
        mockAnthropicCreate.mockRejectedValueOnce(Object.assign(new Error("refused"), { status }));
        const err = await service.extractExpenseItems("exp-1").catch((e) => e);
        expect(err.getStatus?.()).toBe(503);
        expect(err.getResponse()).toEqual({
          message: "AI scanning isn't available right now. Please try again later.",
          code: "AI_UNAVAILABLE",
        });
      }
      expect(recordAiUsage).toHaveBeenCalledWith(
        expect.objectContaining({ feature: "ocr.expense_receipt", success: false }),
      );
    });

    it("REG-B801: a single OCR line item's amount is cent-exact, not a float artifact", async () => {
      const lineItemModel = graftExpenseLineItem();
      mockAnthropicCreate.mockResolvedValue({
        content: [
          {
            type: "text",
            // 3 x 0.335 === 1.0050000000000001 in plain JS float multiplication.
            text: JSON.stringify({
              vendor: "Acme",
              items: [{ description: "Delivery", qty: 3, unitCost: 0.335, amount: 3 * 0.335 }],
            }),
          },
        ],
        usage: { input_tokens: 1, output_tokens: 1 },
      });

      await service.extractExpenseItems("exp-1");

      const created = lineItemModel.createMany.mock.calls[0][0].data;
      expect(created[0].amount).toBe(1.01);
      expect(created[0].amount).not.toBe(1.0050000000000001);

      const updateData = prisma.expense.update.mock.calls[0][0].data;
      expect(updateData.amount).toBe(1.01);
    });

    it("REG-B801: each OCR line item is rounded on write, so the stored lines sum exactly to the header total", async () => {
      const lineItemModel = graftExpenseLineItem();
      mockAnthropicCreate.mockResolvedValue({
        content: [
          {
            type: "text",
            text: JSON.stringify({
              vendor: "Acme",
              items: [
                { description: "A", amount: 0.005 },
                { description: "B", amount: 0.005 },
              ],
            }),
          },
        ],
        usage: { input_tokens: 1, output_tokens: 1 },
      });

      await service.extractExpenseItems("exp-1");

      const created = lineItemModel.createMany.mock.calls[0][0].data;
      expect(created.map((li: any) => li.amount)).toEqual([0.01, 0.01]);

      const updateData = prisma.expense.update.mock.calls[0][0].data;
      expect(updateData.amount).toBe(0.02);
    });
  });

  // SA-1057 F-2: a real-instant column (a credit note's or a payment's createdAt) is filtered on the tenant's own days, so a
  // credit at 23:30 Chicago on Oct 31 is October's in Refund History and Receivable Summary as it is in the P&L. The head filtered
  // `lte: 2026-10-31T23:59:59.999Z` (calendar stamps) and left it out.
  describe("SA-1057 F-2: Refund History and Receivable Summary window real instants on the tenant's days", () => {
    const OCT_CHICAGO = {
      gte: new Date("2026-10-01T05:00:00.000Z"),
      lt: new Date("2026-11-01T05:00:00.000Z"),
    };

    beforeEach(() => {
      prisma.tenantConfig.findUnique.mockResolvedValue({ timezone: "America/Chicago" });
    });

    it("getRefundHistory: void payments and applied credit notes filter on the tenant-local instants", async () => {
      await service.getRefundHistory("2026-10-01", "2026-10-31");
      // W-1503 H-2b: a void is dated voidedAt, else bouncedAt, else createdAt; each on the same instants.
      expect(prisma.invoicePayment.findMany.mock.calls[0][0].where.OR).toEqual([
        { voidedAt: OCT_CHICAGO },
        { voidedAt: null, bouncedAt: OCT_CHICAGO },
        { voidedAt: null, bouncedAt: null, createdAt: OCT_CHICAGO },
      ]);
      expect(prisma.creditNote.findMany.mock.calls[0][0].where.createdAt).toEqual(OCT_CHICAGO);
    });

    it("getReceivableSummary: the credit-note read filters on the tenant-local instants", async () => {
      await service.getReceivableSummary("2026-10-01", "2026-10-31");
      expect(prisma.creditNote.findMany.mock.calls[0][0].where.createdAt).toEqual(OCT_CHICAGO);
    });

    it("a null zone keeps UTC days (the same window as today)", async () => {
      prisma.tenantConfig.findUnique.mockResolvedValue(null);
      await service.getRefundHistory("2026-10-01", "2026-10-31");
      expect(prisma.creditNote.findMany.mock.calls[0][0].where.createdAt).toEqual({
        gte: new Date("2026-10-01T00:00:00.000Z"),
        lt: new Date("2026-11-01T00:00:00.000Z"),
      });
    });
  });

  // SA-1057 F-4 / SA-906 MUST 3: RECEIPTS (collected money) keep master's bounds: UTC days, `now` as the cap, whatever the tenant's
  // zone. The head moved them to the tenant's today, which hid an evening payment (west of UTC) or today's morning payment (east)
  // until local midnight. SA-943 PR-B moves receipts to the tenant's zone; until then these rows pin master.
  describe("SA-1057 F-4: receipts keep master's bounds at every site (R13)", () => {
    const settledOf = (where: any) => where.OR[0].settledAt as { gte: Date; lte: Date };
    const setNow = (iso: string, zone: string | null) => {
      jest.useFakeTimers({
        now: new Date(iso),
        doNotFake: ["nextTick", "setImmediate", "setTimeout"],
      });
      prisma.tenantConfig.findUnique.mockResolvedValue(zone ? { timezone: zone } : null);
    };
    afterEach(() => jest.useRealTimers());

    it("R13a: Chicago, a manual payment dated 2026-10-01 (stored 00:00Z) stays in October's cash flow", async () => {
      setNow("2026-11-05T15:00:00.000Z", "America/Chicago");
      await service.getCashFlow("2026-10-01", "2026-10-31");
      expect(settledOf(prisma.invoicePayment.findMany.mock.calls[0][0].where)).toEqual({
        gte: new Date("2026-10-01T00:00:00.000Z"),
        lte: new Date("2026-10-31T23:59:59.999Z"),
      });
    });

    it("R13b: Chicago at 2026-10-31T01:00Z (Oct 30 20:00 CDT): the dashboard's today, month and monthly bucket end at now", async () => {
      const NOW_ISO = "2026-10-31T01:00:00.000Z";
      setNow(NOW_ISO, "America/Chicago");
      prisma.invoicePayment.aggregate.mockResolvedValue({ _sum: { amount: 0 } });
      await service.getFinanceDashboard();
      const bounds = prisma.invoicePayment.aggregate.mock.calls.map((c: any) =>
        settledOf(c[0].where),
      );
      const now = new Date(NOW_ISO);
      expect(bounds).toContainEqual({ gte: new Date("2026-10-31T00:00:00.000Z"), lte: now }); // today
      expect(bounds).toContainEqual({ gte: new Date("2026-10-01T00:00:00.000Z"), lte: now }); // this month + October's bucket
      expect(bounds.map((b) => b.lte.toISOString())).not.toContain("2026-10-30T23:59:59.999Z");
    });

    it("R13c: Sydney at 2026-10-31T23:30Z (Nov 1 10:30 AEDT): the dashboard's today still opens at the UTC day", async () => {
      setNow("2026-10-31T23:30:00.000Z", "Australia/Sydney");
      prisma.invoicePayment.aggregate.mockResolvedValue({ _sum: { amount: 0 } });
      await service.getFinanceDashboard();
      const bounds = prisma.invoicePayment.aggregate.mock.calls.map((c: any) =>
        settledOf(c[0].where),
      );
      expect(bounds).toContainEqual({
        gte: new Date("2026-10-31T00:00:00.000Z"),
        lte: new Date("2026-10-31T23:30:00.000Z"),
      }); // the UTC day, not the tenant's own Sydney day (which would open at 2026-10-31T13:00Z)
      expect(bounds.map((b) => b.gte.toISOString())).not.toContain("2026-10-31T13:00:00.000Z");
    });

    it("R13d: Chicago, no `to`: cash flow, payments received and time to get paid end at now; a named `to` ends its day", async () => {
      const NOW_ISO = "2026-10-31T01:00:00.000Z";
      setNow(NOW_ISO, "America/Chicago");
      const now = new Date(NOW_ISO);
      const endOf30 = new Date("2026-10-30T23:59:59.999Z");
      const lteOfCall = (mock: jest.Mock, i: number) => settledOf(mock.mock.calls[i][0].where).lte;

      await service.getCashFlow();
      await service.getPaymentsReceivedReport();
      await service.getTimeToGetPaid();
      expect(lteOfCall(prisma.invoicePayment.findMany, 0)).toEqual(now); // cash flow
      expect(lteOfCall(prisma.invoicePayment.findMany, 1)).toEqual(now); // payments received
      expect(prisma.invoice.findMany.mock.calls.at(-1)![0].where.paidAt.lte).toEqual(now); // time to get paid

      await service.getCashFlow(undefined, "2026-10-30");
      await service.getPaymentsReceivedReport(undefined, "2026-10-30");
      await service.getTimeToGetPaid(undefined, "2026-10-30");
      expect(lteOfCall(prisma.invoicePayment.findMany, 2)).toEqual(endOf30);
      expect(lteOfCall(prisma.invoicePayment.findMany, 3)).toEqual(endOf30);
      expect(prisma.invoice.findMany.mock.calls.at(-1)![0].where.paidAt.lte).toEqual(endOf30);
    });

    it("R13f: a named `to` AFTER now keeps the end of its own day, uncapped, at all three sites (master)", async () => {
      setNow("2026-10-31T01:00:00.000Z", "America/Chicago");
      const endOfNov15 = new Date("2026-11-15T23:59:59.999Z");
      const lteOfCall = (mock: jest.Mock, i: number) => settledOf(mock.mock.calls[i][0].where).lte;

      await service.getCashFlow(undefined, "2026-11-15");
      await service.getPaymentsReceivedReport(undefined, "2026-11-15");
      await service.getTimeToGetPaid(undefined, "2026-11-15");
      expect(lteOfCall(prisma.invoicePayment.findMany, 0)).toEqual(endOfNov15);
      expect(lteOfCall(prisma.invoicePayment.findMany, 1)).toEqual(endOfNov15);
      expect(prisma.invoice.findMany.mock.calls.at(-1)![0].where.paidAt.lte).toEqual(endOfNov15);
    });

    it("R13e: the mobile year to date is master's UTC year to now", async () => {
      const NOW_ISO = "2026-10-31T01:00:00.000Z";
      setNow(NOW_ISO, "America/Chicago");
      prisma.invoicePayment.aggregate.mockResolvedValue({ _sum: { amount: 0 } });
      await service.getMobileDashboard();
      expect(settledOf(prisma.invoicePayment.aggregate.mock.calls[0][0].where)).toEqual({
        gte: new Date("2026-01-01T00:00:00.000Z"),
        lte: new Date(NOW_ISO),
      });
    });
  });
});
