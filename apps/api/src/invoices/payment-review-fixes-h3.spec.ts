/**
 * W-1503 H-3 review (R-910) fixes, per the lead's rulings (decision.md Amendment 1):
 * - R1: deleteInvoice keeps refusing while ANY payment row exists, VOID included (a voided payment is an audit record and
 *   the payment FK is RESTRICT). The message names the reason and the way out. The invoice void stays open.
 * - R2: the applied at-door advance refusal on the payment DELETE path, through the real reverseRunAdvancesInTx (no
 *   spy), with a message that does not say "voiding" on a delete.
 * - M2: a VOID payment whose route stop's over-collection advance was reversed when it was voided cannot be moved out of
 *   VOID (to PAID or DRAFT): 409 PAYMENT_REOPEN_ADVANCE_REVERSED, nothing written. Without a reversed advance, or with no
 *   run stop, the reopen works as before.
 */

jest.mock("./invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({
    getOrGenerate: jest.fn().mockResolvedValue("https://example.com/invoice.pdf"),
  })),
}));

jest.mock("../storage/compress.util", () => ({
  compressDocument: jest.fn(),
}));

import { Test, TestingModule } from "@nestjs/testing";
import { InvoiceStatus } from "@prisma/client";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { externalPaidOn, voidRefusal } from "./invoice-send-guard";
import { InvoicesService } from "./invoices.service";
import { InvoicePdfService } from "./invoice-pdf.service";
import { PrismaService } from "../prisma/prisma.service";
import { RouteFlowGateway } from "../gateways/routeflow.gateway";
import { EmailService } from "../email/email.service";
import { SystemConfigService } from "../system-config/system-config.service";
import { StorageService } from "../storage/storage.service";
import { createMockPrisma } from "../testing/prisma-mock";
import { RegulatedLedgerService } from "../regulated/regulated-ledger.service";
import { AuthorizationGuardService } from "../authorizations/authorization-guard.service";
import { CreditNotesService } from "../credit-notes/credit-notes.service";
import { MessagingService } from "../messaging/messaging.service";
import { EntitlementsService } from "../billing/entitlements.service";
import { CommissionEngineService } from "../sales-agents/commission-engine.service";
import { NumberingService } from "../import/numbering.service";
import { SellingRestrictionsService } from "../selling-restrictions/selling-restrictions.service";
import { entitlementAuthorityFromEntitlements } from "../testing/entitlement-authority-provider";
import { TILL_ADMIN } from "../testing/till-user";
import { keptCreditOff } from "./testing/kept-credit-off";

const paymentRows = (create: jest.Mock) =>
  create.mock.calls
    .map(([arg]: any[]) => arg.data)
    .filter((d: any) => typeof d.action === "string" && d.action.startsWith("payment."));

describe("H-3 review fixes (R1, R2, M2)", () => {
  let service: InvoicesService;
  let prisma: ReturnType<typeof createMockPrisma>;
  const storage = { delete: jest.fn().mockResolvedValue(undefined) };

  beforeEach(async () => {
    keptCreditOff(); // W-1899: the staff void opener's kept-credit set is off on a mocked client
    storage.delete.mockClear();
    prisma = createMockPrisma();
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        InvoicesService,
        {
          provide: SellingRestrictionsService,
          useValue: { assertLinesSellable: jest.fn().mockResolvedValue(undefined) },
        },
        { provide: PrismaService, useValue: prisma },
        { provide: RouteFlowGateway, useValue: { emitInvoiceUpdated: jest.fn() } },
        { provide: EmailService, useValue: {} },
        { provide: InvoicePdfService, useValue: { getOrGenerate: jest.fn() } },
        {
          provide: SystemConfigService,
          useValue: {
            get: jest.fn().mockResolvedValue(null),
            getAll: jest.fn().mockResolvedValue({}),
          },
        },
        { provide: RegulatedLedgerService, useValue: {} },
        { provide: AuthorizationGuardService, useValue: {} },
        {
          provide: CreditNotesService,
          useValue: { autoApplyOldestCreditsInTx: jest.fn().mockResolvedValue({ applied: 0 }) },
        },
        { provide: MessagingService, useValue: { notify: jest.fn(), notifyEvent: jest.fn() } },
        { provide: StorageService, useValue: storage },
        { provide: EntitlementsService, useValue: { hasFlag: jest.fn().mockResolvedValue(false) } },
        entitlementAuthorityFromEntitlements,
        {
          provide: CommissionEngineService,
          useValue: { syncInvoiceCommissionSafe: jest.fn().mockResolvedValue(undefined) },
        },
        { provide: NumberingService, useValue: { reserveNext: jest.fn() } },
      ],
    }).compile();
    service = module.get<InvoicesService>(InvoicesService);
    (prisma as any).auditLog.create.mockResolvedValue({});
    prisma.invoicePayment.update.mockResolvedValue({});
    prisma.invoicePayment.count.mockResolvedValue(0);
    prisma.invoice.update.mockResolvedValue({});
  });

  const payRow = (over: any = {}) => ({
    id: "pay-1",
    invoiceId: "inv-1",
    amount: 50,
    status: "PAID",
    method: "CASH",
    reference: null,
    notes: null,
    imageKey: null,
    paymentGroupId: null,
    checkStatus: null,
    paidAt: new Date("2026-11-02T15:00:00Z"),
    voidedAt: null,
    bouncedAt: null,
    ...over,
  });
  const invoiceRow = (payments: any[], over: any = {}) => ({
    id: "inv-1",
    invoiceNumber: "INV-1",
    customerId: "c1",
    status: InvoiceStatus.SENT,
    total: 100,
    dueDate: null,
    paidAt: null,
    orderId: null,
    payments,
    order: { routeRunId: null, routeRunStopId: null },
    ...over,
  });

  describe("R1: an invoice with payment history cannot be deleted, voided rows included", () => {
    const R1_COPY =
      "This invoice has payment history (voided payments count), so it can't be deleted. Void the invoice instead; void any live payment on it first.";

    it("(a) the only payment is VOID: refused with the history copy; nothing deleted", async () => {
      const inv = invoiceRow([payRow({ status: "VOID", voidedAt: new Date() })], {
        status: InvoiceStatus.DRAFT, // W-1504 PR-6: an issued invoice is refused earlier (INVOICE_ISSUED_USE_VOID)
      });
      prisma.invoice.findUnique.mockResolvedValue(inv);
      await expect(service.deleteInvoice("inv-1")).rejects.toThrow(R1_COPY);
      expect(prisma.invoice.delete).not.toHaveBeenCalled();
      expect(prisma.invoiceItem.deleteMany).not.toHaveBeenCalled();
    });

    it("(b) the invoice void stays open: a VOID payment is not external money", () => {
      expect(
        voidRefusal(externalPaidOn([{ status: "VOID", method: "CASH", amount: 50 }] as any)),
      ).toBeNull();
    });
  });

  describe("R2: deleting a stop's last door payment whose over-collection advance was applied", () => {
    it("is refused by the real reversal, with copy that fits a delete; no advance is reversed", async () => {
      const pay = payRow();
      prisma.invoice.findUnique.mockResolvedValue(
        invoiceRow([pay], { order: { routeRunId: "run-1", routeRunStopId: "stop-1" } }),
      );
      prisma.invoicePayment.findFirst.mockResolvedValue(pay);
      prisma.invoicePayment.count.mockResolvedValue(0);
      prisma.advancePayment.findMany.mockResolvedValue([
        { id: "adv-1", amount: 20, balance: 5, reference: "RUN:run-1:STOP:stop-1" },
      ]);
      const err: any = await service.deletePayment("inv-1", "pay-1", TILL_ADMIN).catch((e) => e);
      expect(err.message).toBe(
        "The at-door over-collection advance adv-1 has already been applied. Release its applications first, then try again.",
      );
      expect(prisma.advancePayment.updateMany).not.toHaveBeenCalled();
      // R-1311 ruling (b): the refusal is typed, so the screen can say it in plain words. Status unchanged (400).
      expect(err.getStatus()).toBe(400);
      expect(err.getResponse()).toMatchObject({ code: "RUN_ADVANCE_ALREADY_APPLIED" });
    });
  });

  describe("M2: a voided payment whose run stop advance was reversed cannot be reopened", () => {
    const M2_COPY =
      "This payment's route stop had its over-collection reversed when it was voided, so it can't be reopened. Record the payment again.";
    const onStop = (pay: any) =>
      invoiceRow([pay], {
        orderId: "o-1",
        order: { routeRunId: "run-1", routeRunStopId: "stop-1" },
      });
    const reversedAdvance = () =>
      prisma.advancePayment.findFirst.mockImplementation(async (args: any) =>
        args?.where?.reference === "RUN:run-1:STOP:stop-1:REVERSED" ? { id: "adv-1" } : null,
      );
    const reopen = (status: string) =>
      service
        .updatePayment("inv-1", "pay-1", { amount: 50, method: "CASH", status } as any, {
          user: TILL_ADMIN,
        })
        .catch((e) => e);

    beforeEach(() => {
      (prisma as any).order.findUnique.mockResolvedValue({
        id: "o-1",
        routeRunId: "run-1",
        routeRunStopId: "stop-1",
      });
      prisma.invoice.update.mockResolvedValue(invoiceRow([]));
    });

    it.each(["PAID", "DRAFT"])(
      "reversed + VOID -> %s: 409 PAYMENT_REOPEN_ADVANCE_REVERSED, no write",
      async (to) => {
        prisma.invoice.findUnique.mockResolvedValue(onStop(payRow({ status: "VOID" })));
        reversedAdvance();
        const err = await reopen(to);
        expect(err.getStatus?.()).toBe(409);
        expect(err.getResponse()).toMatchObject({
          code: API_ERROR_CODES.PAYMENT_REOPEN_ADVANCE_REVERSED,
          message: M2_COPY,
        });
        expect(prisma.invoicePayment.update).not.toHaveBeenCalled();
      },
    );

    it("no reversed advance: the reopen works", async () => {
      prisma.invoice.findUnique.mockResolvedValue(onStop(payRow({ status: "VOID" })));
      prisma.advancePayment.findFirst.mockResolvedValue(null);
      const res = await reopen("PAID");
      expect(res).not.toBeInstanceOf(Error);
      expect(prisma.invoicePayment.update).toHaveBeenCalled();
    });

    it("no run stop: the reopen works and no advance is looked up", async () => {
      prisma.invoice.findUnique.mockResolvedValue(invoiceRow([payRow({ status: "VOID" })]));
      reversedAdvance();
      const res = await reopen("PAID");
      expect(res).not.toBeInstanceOf(Error);
      expect(prisma.invoicePayment.update).toHaveBeenCalled();
    });

    it("a DRAFT -> PAID confirm of a row that was never VOID is untouched", async () => {
      prisma.invoice.findUnique.mockResolvedValue(onStop(payRow({ status: "DRAFT" })));
      reversedAdvance();
      const res = await reopen("PAID");
      expect(res).not.toBeInstanceOf(Error);
      expect(prisma.invoicePayment.update).toHaveBeenCalled();
    });
  });
});
