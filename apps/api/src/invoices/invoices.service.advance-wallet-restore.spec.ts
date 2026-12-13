/**
 * WP1 + W-1556 (SA-1552): an ADVANCE application that is deleted, voided or released gives its money back to the
 * advance through the one conditional writer (customers/advance-balance-write.ts), and a reversed (`:REVERSED`)
 * advance takes nothing back (coded 409, nothing else changes, so the caller's tx rolls back). Moved out of
 * invoices.service.spec.ts, which is at its size-ratchet ceiling; the module setup mirrors that file's.
 */

// Prevent Jest from traversing ESM-only dependencies (mirrors invoices.service.spec.ts).
jest.mock("./invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({
    getOrGenerate: jest.fn().mockResolvedValue("https://example.com/invoice.pdf"),
  })),
}));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));
jest.mock("../common/db-locks", () => require("../common/testing/pass-through-locks").locks());

import { Test, TestingModule } from "@nestjs/testing";
import { BadRequestException, ConflictException } from "@nestjs/common";
import { InvoiceStatus } from "@prisma/client";
import { InvoicesService } from "./invoices.service";
import { InvoicePdfService } from "./invoice-pdf.service";
import { PrismaService } from "../prisma/prisma.service";
import { NumberingService } from "../import/numbering.service";
import { RouteFlowGateway } from "../gateways/routeflow.gateway";
import { EmailService } from "../email/email.service";
import { SystemConfigService } from "../system-config/system-config.service";
import { StorageService } from "../storage/storage.service";
import { createMockPrisma } from "../testing/prisma-mock";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { RegulatedLedgerService } from "../regulated/regulated-ledger.service";
import { AuthorizationGuardService } from "../authorizations/authorization-guard.service";
import { CreditNotesService } from "../credit-notes/credit-notes.service";
import { MessagingService } from "../messaging/messaging.service";
import { EntitlementsService } from "../billing/entitlements.service";
import { CommissionEngineService } from "../sales-agents/commission-engine.service";
import { SellingRestrictionsService } from "../selling-restrictions/selling-restrictions.service";
import { entitlementAuthorityFromEntitlements } from "../testing/entitlement-authority-provider";
import { fillSparseCasBasis } from "./testing/sparse-line-fixtures";
import { TILL_ADMIN, tillCalls } from "../testing/till-user";
import { keptCreditOff } from "./testing/kept-credit-off";

describe("InvoicesService: ADVANCE applications give money back only to a live advance", () => {
  let service: InvoicesService;
  let prisma: ReturnType<typeof createMockPrisma>;

  beforeEach(async () => {
    keptCreditOff(); // W-1899: the staff void opener's kept-credit set is off on a mocked client
    fillSparseCasBasis();
    prisma = createMockPrisma();
    prisma.orderItem.updateMany.mockResolvedValue({ count: 1 } as any);
    prisma.invoice.findFirst.mockResolvedValue({ items: [] });
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        InvoicesService,
        {
          provide: SellingRestrictionsService,
          useValue: {
            assertLinesSellable: jest.fn().mockResolvedValue(undefined),
            checkLinesSellable: jest.fn().mockResolvedValue({ outcome: "ALLOW", reasons: [] }),
          },
        },
        { provide: PrismaService, useValue: prisma },
        {
          provide: RouteFlowGateway,
          useValue: { emitInvoiceUpdated: jest.fn(), emitInvoiceCreated: jest.fn() },
        },
        { provide: EmailService, useValue: { sendInvoice: jest.fn() } },
        { provide: InvoicePdfService, useValue: { getOrGenerate: jest.fn() } },
        {
          provide: SystemConfigService,
          useValue: { get: jest.fn(), getAll: jest.fn().mockResolvedValue({}), set: jest.fn() },
        },
        {
          provide: RegulatedLedgerService,
          useValue: {
            writeSaleEntries: jest.fn(),
            reverseInvoiceEntries: jest.fn(),
            settleRegulatedLedger: jest.fn().mockResolvedValue({ written: 0, amendedPeriod: null }),
            correctSaleForPriceChange: jest.fn(),
          },
        },
        {
          provide: AuthorizationGuardService,
          useValue: {
            assertAuthorizedOrThrow: jest.fn().mockResolvedValue(undefined),
            checkAuthorized: jest.fn().mockResolvedValue({ blocked: [] }),
          },
        },
        {
          provide: CreditNotesService,
          useValue: {
            autoApplyOldestCreditsInTx: jest
              .fn()
              .mockResolvedValue({ applied: 0, invoiceStatus: null }),
            settleOrderCreditsInTx: jest.fn().mockResolvedValue({ applied: 0, unapplied: 0 }),
            releaseInvoiceCreditsInTx: jest.fn().mockResolvedValue([]),
          },
        },
        { provide: MessagingService, useValue: { notify: jest.fn(), notifyEvent: jest.fn() } },
        {
          provide: StorageService,
          useValue: { upload: jest.fn(), presignedUrl: jest.fn(), delete: jest.fn() },
        },
        { provide: EntitlementsService, useValue: { hasFlag: jest.fn().mockResolvedValue(false) } },
        entitlementAuthorityFromEntitlements,
        {
          provide: CommissionEngineService,
          useValue: {
            syncInvoiceCommissionSafe: jest.fn().mockResolvedValue(undefined),
            syncOrderInvoices: jest.fn().mockResolvedValue(undefined),
            removeInvoiceCommission: jest.fn().mockResolvedValue(undefined),
          },
        },
        { provide: NumberingService, useValue: { reserveNext: jest.fn() } },
      ],
    }).compile();
    service = module.get(InvoicesService);
  });

  const { delPay, voidPay } = tillCalls(() => service);
  /** W-1503 H-3: a staff delete voids through voidPaymentInTx, which reads the row again under the lock. */
  const voidReads = (row: Record<string, unknown>) =>
    prisma.invoicePayment.findFirst.mockResolvedValue({ invoiceId: "inv-1", ...row });

  // WP1 — an ADVANCE InvoicePayment debits AdvancePayment.balance when applied
  // (customers.service.applyAdvancePaymentToInvoice). Deleting/voiding that
  // application must restore the balance inline, in the same tx, or the
  // customer's advance wallet is silently understated while the invoice
  // re-opens. Advances have no status machinery, so a plain increment is the
  // complete inverse — unlike CREDIT_NOTE, which is refused outright above.
  describe("WP1 — ADVANCE payment balance restore on delete/void", () => {
    it("deletePayment restores AdvancePayment.balance when deleting an ADVANCE application", async () => {
      prisma.invoice.findUnique.mockResolvedValue({
        id: "inv-1",
        invoiceNumber: "INV-1",
        customerId: "cust-1",
        status: InvoiceStatus.PARTIAL,
        total: 100,
        dueDate: null,
        payments: [
          {
            id: "pay-adv",
            amount: 40,
            status: "PAID",
            method: "ADVANCE",
            advancePaymentId: "ap-1",
          },
        ],
      });
      prisma.invoice.update.mockResolvedValue({
        id: "inv-1",
        invoiceNumber: "INV-1",
        customerId: "cust-1",
        total: 100,
      });

      voidReads({
        id: "pay-adv",
        amount: 40,
        status: "PAID",
        method: "ADVANCE",
        advancePaymentId: "ap-1",
      });
      prisma.advancePayment.updateMany.mockResolvedValue({ count: 1 }); // W-1556: the conditional credit matched
      await delPay("inv-1", "pay-adv");

      expect(prisma.advancePayment.updateMany).toHaveBeenCalledWith({
        where: {
          id: "ap-1",
          OR: [{ reference: null }, { NOT: { reference: { endsWith: ":REVERSED" } } }],
        },
        data: { balance: { increment: 40 } },
      });
      // W-1503 H-3: the row stays, VOID
      expect(prisma.invoicePayment.delete).not.toHaveBeenCalled();
      expect(prisma.invoicePayment.update).toHaveBeenCalledWith({
        where: { id: "pay-adv" },
        data: {
          status: "VOID",
          voidedAt: expect.any(Date),
          voidedById: TILL_ADMIN.sub,
          voidReason: "STAFF_VOID",
        },
      });
    });

    it("deletePayment does not re-restore an already-VOID ADVANCE payment (voidPayment already did)", async () => {
      // W-1899: the staff void opener reads the clicked row itself (before it, the row came off the invoice's list)
      prisma.invoicePayment.findFirst.mockResolvedValue({
        id: "pay-adv",
        amount: 40,
        status: "VOID",
        method: "ADVANCE",
        advancePaymentId: "ap-1",
      });
      prisma.invoice.findUnique.mockResolvedValue({
        id: "inv-1",
        invoiceNumber: "INV-1",
        customerId: "cust-1",
        status: InvoiceStatus.SENT,
        total: 100,
        dueDate: null,
        payments: [
          {
            id: "pay-adv",
            amount: 40,
            status: "VOID",
            method: "ADVANCE",
            advancePaymentId: "ap-1",
          },
        ],
      });
      prisma.invoice.update.mockResolvedValue({
        id: "inv-1",
        invoiceNumber: "INV-1",
        customerId: "cust-1",
        total: 100,
      });

      await delPay("inv-1", "pay-adv");

      // W-1503 H-3: an already-VOID row is left untouched (no write at all)
      expect(prisma.advancePayment.updateMany).not.toHaveBeenCalled();
      expect(prisma.invoicePayment.delete).not.toHaveBeenCalled();
      expect(prisma.invoicePayment.update).not.toHaveBeenCalled();
    });

    it("voidPayment restores AdvancePayment.balance when voiding an ADVANCE application", async () => {
      prisma.invoicePayment.findFirst.mockResolvedValue({
        id: "pay-adv",
        invoiceId: "inv-1",
        status: "PAID",
        method: "ADVANCE",
        amount: 25.5,
        advancePaymentId: "ap-2",
      });
      prisma.invoice.findUnique.mockResolvedValue({
        id: "inv-1",
        invoiceNumber: "INV-1",
        customerId: "cust-1",
        status: InvoiceStatus.PARTIAL,
        total: 100,
        dueDate: null,
        paidAt: null,
        payments: [],
      });

      prisma.advancePayment.updateMany.mockResolvedValue({ count: 1 }); // W-1556: the conditional credit matched
      await voidPay("inv-1", "pay-adv");

      expect(prisma.advancePayment.updateMany).toHaveBeenCalledWith({
        where: {
          id: "ap-2",
          OR: [{ reference: null }, { NOT: { reference: { endsWith: ":REVERSED" } } }],
        },
        data: { balance: { increment: 25.5 } },
      });
      expect(prisma.invoicePayment.update).toHaveBeenCalledWith({
        where: { id: "pay-adv" },
        data: {
          status: "VOID",
          voidedAt: expect.any(Date),
          voidedById: TILL_ADMIN.sub,
          voidReason: "STAFF_VOID",
        },
      });
    });

    it("deletePayment does not touch AdvancePayment for non-ADVANCE methods", async () => {
      prisma.invoice.findUnique.mockResolvedValue({
        id: "inv-1",
        invoiceNumber: "INV-1",
        customerId: "cust-1",
        status: InvoiceStatus.PARTIAL,
        total: 100,
        dueDate: null,
        payments: [{ id: "pay-cash", amount: 40, status: "PAID", method: "CASH" }],
      });
      prisma.invoice.update.mockResolvedValue({
        id: "inv-1",
        invoiceNumber: "INV-1",
        customerId: "cust-1",
        total: 100,
      });

      voidReads({ id: "pay-cash", amount: 40, status: "PAID", method: "CASH" });
      await delPay("inv-1", "pay-cash");

      expect(prisma.advancePayment.updateMany).not.toHaveBeenCalled();
    });

    it("voidPayment does not touch AdvancePayment for non-ADVANCE methods", async () => {
      prisma.invoicePayment.findFirst.mockResolvedValue({
        id: "pay-cash",
        invoiceId: "inv-1",
        status: "PAID",
        method: "CASH",
        amount: 40,
      });
      prisma.invoice.findUnique.mockResolvedValue({
        id: "inv-1",
        invoiceNumber: "INV-1",
        customerId: "cust-1",
        status: InvoiceStatus.PARTIAL,
        total: 100,
        dueDate: null,
        paidAt: null,
        payments: [],
      });

      await voidPay("inv-1", "pay-cash");

      expect(prisma.advancePayment.updateMany).not.toHaveBeenCalled();
    });

    it("deletePayment still refuses a CREDIT_NOTE payment without touching AdvancePayment", async () => {
      prisma.invoice.findUnique.mockResolvedValue({
        id: "inv-1",
        status: InvoiceStatus.PARTIAL,
        total: 100,
        dueDate: null,
        payments: [{ id: "pay-cn", amount: 40, status: "PAID", method: "CREDIT_NOTE" }],
      });

      voidReads({ id: "pay-cn", amount: 40, status: "PAID", method: "CREDIT_NOTE" });
      await expect(delPay("inv-1", "pay-cn")).rejects.toThrow(BadRequestException);
      expect(prisma.advancePayment.updateMany).not.toHaveBeenCalled();
    });

    it("voidPayment still refuses a CREDIT_NOTE payment without touching AdvancePayment", async () => {
      prisma.invoicePayment.findFirst.mockResolvedValue({
        id: "pay-cn",
        invoiceId: "inv-1",
        status: "PAID",
        method: "CREDIT_NOTE",
      });

      await expect(voidPay("inv-1", "pay-cn")).rejects.toThrow(BadRequestException);
      expect(prisma.advancePayment.updateMany).not.toHaveBeenCalled();
    });
  });

  // W-1556 (SA-1552): a reversed (`:REVERSED`) advance takes no money back. Each writer below returns an ADVANCE
  // application to the wallet through the one conditional write (advance-balance-write.ts); when that write matches
  // nothing (the advance was reversed) the writer must throw a coded 409 and change nothing else, so its tx rolls back.
  describe("W-1556 — a reversed advance takes no money back", () => {
    const reversedAdvance = { count: 0 }; // what the conditional write returns on a :REVERSED advance

    it("deletePayment refuses (409 ADVANCE_REVERSED) and deletes nothing", async () => {
      prisma.invoice.findUnique.mockResolvedValue({
        id: "inv-1",
        invoiceNumber: "INV-1",
        customerId: "cust-1",
        status: InvoiceStatus.PARTIAL,
        total: 100,
        dueDate: null,
        payments: [
          {
            id: "pay-adv",
            amount: 40,
            status: "PAID",
            method: "ADVANCE",
            advancePaymentId: "ap-rev",
          },
        ],
      });
      voidReads({
        id: "pay-adv",
        amount: 40,
        status: "PAID",
        method: "ADVANCE",
        advancePaymentId: "ap-rev",
      });
      prisma.advancePayment.updateMany.mockResolvedValue(reversedAdvance);

      const err = await delPay("inv-1", "pay-adv").catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ConflictException);
      expect((err as ConflictException).getResponse()).toMatchObject({
        code: API_ERROR_CODES.ADVANCE_REVERSED,
      });
      expect(prisma.invoicePayment.delete).not.toHaveBeenCalled();
      expect(prisma.invoicePayment.update).not.toHaveBeenCalled();
    });

    it("voidPayment refuses (409 ADVANCE_REVERSED) and leaves the payment PAID", async () => {
      prisma.invoicePayment.findFirst.mockResolvedValue({
        id: "pay-adv",
        invoiceId: "inv-1",
        status: "PAID",
        method: "ADVANCE",
        amount: 25.5,
        advancePaymentId: "ap-rev",
      });
      prisma.advancePayment.updateMany.mockResolvedValue(reversedAdvance);

      const err = await voidPay("inv-1", "pay-adv").catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ConflictException);
      expect((err as ConflictException).getResponse()).toMatchObject({
        code: API_ERROR_CODES.ADVANCE_REVERSED,
      });
      expect(prisma.invoicePayment.update).not.toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ status: "VOID" }) }),
      );
    });

    it("releaseWalletPaymentsInTx refuses (409 ADVANCE_REVERSED) and deletes no application", async () => {
      prisma.invoicePayment.findMany.mockResolvedValue([
        {
          id: "pay-adv",
          amount: 30,
          status: "PAID",
          method: "ADVANCE",
          advancePaymentId: "ap-rev",
        },
      ]);
      prisma.advancePayment.updateMany.mockResolvedValue(reversedAdvance);

      const err = await service.releaseWalletPaymentsInTx(prisma, "inv-1").catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ConflictException);
      expect((err as ConflictException).getResponse()).toMatchObject({
        code: API_ERROR_CODES.ADVANCE_REVERSED,
      });
      expect(prisma.invoicePayment.delete).not.toHaveBeenCalled();
    });

    it("an advance that is not reversed still takes the money back through the conditional write", async () => {
      prisma.invoicePayment.findMany.mockResolvedValue([
        {
          id: "pay-adv",
          tenantId: "t-acme", // W-1503 K3: the release writes a payment.released row, which names the tenant
          invoiceId: "inv-1",
          amount: 30,
          status: "PAID",
          method: "ADVANCE",
          advancePaymentId: "ap-1",
        },
      ]);
      prisma.advancePayment.updateMany.mockResolvedValue({ count: 1 });

      await expect(service.releaseWalletPaymentsInTx(prisma, "inv-1")).resolves.toEqual({
        credits: [],
        advances: 30,
      });
      expect(prisma.advancePayment.updateMany).toHaveBeenCalledWith({
        where: {
          id: "ap-1",
          OR: [{ reference: null }, { NOT: { reference: { endsWith: ":REVERSED" } } }],
        },
        data: { balance: { increment: 30 } },
      });
      expect(prisma.invoicePayment.delete).toHaveBeenCalledWith({ where: { id: "pay-adv" } });
    });
  });
});
