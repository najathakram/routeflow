/**
 * W-1503 H-3 (SA-1549 D2, owner Q4a, NEW-6): staff Delete on a payment becomes a void. The route keeps its counter lock,
 * `assertOpen` and its refusal on a voided invoice, then voids through the one writer (`voidPaymentInTx`, reason
 * STAFF_VOID): the row stays, VOID, with `voidedAt` and one `payment.voided` audit row; the receipt image is kept; and the
 * run advance is reversed when a stop's last confirmed door payment goes, as on every void. An already-VOID row is left
 * untouched (no write at all) and the call succeeds, so an old client's delete of a bounced row is harmless.
 *
 * Own file: invoices.service.spec.ts is at its size ratchet. The harness is the one in payment-audit-writers.spec.ts.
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

describe("deletePayment voids instead of deleting (H-3)", () => {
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
    amount: 1500,
    status: "PAID",
    method: "CASH",
    reference: null,
    imageKey: null,
    paymentGroupId: null,
    paidAt: new Date("2026-11-02T15:00:00Z"),
    voidedAt: null,
    bouncedAt: null,
    ...over,
  });
  const invoiceRow = (
    payments: any[],
    order: any = { routeRunId: null, routeRunStopId: null },
  ) => ({
    id: "inv-1",
    invoiceNumber: "INV-1",
    customerId: "c1",
    status: InvoiceStatus.PAID,
    total: 1500,
    dueDate: null,
    paidAt: new Date("2026-11-02T15:00:00Z"),
    payments,
    order,
  });
  const given = (pay: any, order?: any) => {
    prisma.invoice.findUnique.mockResolvedValue(invoiceRow([pay], order));
    prisma.invoicePayment.findFirst.mockResolvedValue(pay);
  };
  const rows = () => paymentRows((prisma as any).auditLog.create);

  it("a confirmed payment is voided, not deleted: the row stays VOID with voidedAt", async () => {
    given(payRow());
    await service.deletePayment("inv-1", "pay-1", TILL_ADMIN);
    expect(prisma.invoicePayment.delete).not.toHaveBeenCalled();
    expect(prisma.invoicePayment.update).toHaveBeenCalledWith({
      where: { id: "pay-1" },
      data: {
        status: "VOID",
        voidedAt: expect.any(Date),
        voidedById: TILL_ADMIN.sub,
        voidReason: "STAFF_VOID",
      },
    });
  });

  it("writes one payment.voided row with reason STAFF_VOID and the signed-in user", async () => {
    given(payRow());
    await service.deletePayment("inv-1", "pay-1", TILL_ADMIN);
    expect(rows().map((r: any) => r.action)).toEqual(["payment.voided"]);
    expect(rows()[0]).toMatchObject({ entityId: "pay-1", userId: TILL_ADMIN.sub });
    expect(rows()[0].meta).toMatchObject({ reason: "STAFF_VOID" });
  });

  it("keeps the receipt image", async () => {
    given(payRow({ imageKey: "receipts/pay-1.jpg" }));
    prisma.invoicePayment.count.mockResolvedValue(0);
    await service.deletePayment("inv-1", "pay-1", TILL_ADMIN);
    expect(storage.delete).not.toHaveBeenCalled();
  });

  it("reverses the run advance when a stop's last confirmed door payment goes (NEW-6)", async () => {
    given(payRow(), { routeRunId: "run-1", routeRunStopId: "stop-1" });
    const reverse = jest.spyOn(service, "reverseRunAdvancesInTx").mockResolvedValue(1);
    await service.deletePayment("inv-1", "pay-1", TILL_ADMIN);
    expect(reverse).toHaveBeenCalledWith(expect.anything(), {
      runId: "run-1",
      stopId: "stop-1",
      reason: "door payments voided",
    });
  });

  it("an already-VOID (bounced) row is left untouched and the call succeeds", async () => {
    const bounced = payRow({ status: "VOID", bouncedAt: new Date("2026-11-20T15:00:00Z") });
    given(bounced);
    await expect(service.deletePayment("inv-1", "pay-1", TILL_ADMIN)).resolves.toBeDefined();
    expect(prisma.invoicePayment.delete).not.toHaveBeenCalled();
    expect(prisma.invoicePayment.update).not.toHaveBeenCalled();
    expect(prisma.invoice.update).not.toHaveBeenCalled();
    expect(prisma.advancePayment.updateMany).not.toHaveBeenCalled();
    expect(rows()).toEqual([]);
  });
});
