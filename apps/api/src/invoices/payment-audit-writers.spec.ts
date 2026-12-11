/**
 * W-1503 H-2 (SA-1549 D2, M1-16): the payment void stamps `voidedAt` in the same update, and every edit, void and bounce
 * writes exactly ONE `payment.*` audit row inside the writer's transaction (entity "payment", id = the payment id). Until
 * H-5 adds the columns, the actor and the void reason live only in that row.
 *
 * Own file: invoices.service.spec.ts is at its size ratchet. The service harness is the one in invoices.payment-rounding.spec.ts.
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
import { AfterCommit } from "../common/after-commit";
import { voidPaymentInTx } from "./payment-void-tx";
import { withVoidStamp } from "./payment-audit";

import * as checkBounce from "./check-bounce";
import { withAfterCommit as openTx } from "../common/after-commit";
import { keptCreditOff } from "./testing/kept-credit-off";

// W-1473 C3: these pins drive setCheckStatus's own clicked-row path on a mocked client (rows without relations), so the
// whole-check plan is off here (the same transaction, no customer lock, a null plan); check-bounce.db.spec.ts and
// check-bounce.spec.ts pin the plan, its locks and its writes.
beforeEach(() => {
  jest
    .spyOn(checkBounce, "runCheckStatusTx")
    .mockImplementation((prisma: any, _args, fn) =>
      openTx(prisma, (tx, after) => fn(tx, after, null)),
    );
});

/** The `payment.*` rows written, as `{ action, entityType, entityId, userId, meta }`. */
const paymentRows = (create: jest.Mock) =>
  create.mock.calls
    .map(([arg]: any[]) => arg.data)
    .filter((d: any) => typeof d.action === "string" && d.action.startsWith("payment."));

describe("voidPaymentInTx (H-2)", () => {
  function harness() {
    const tx: any = {
      $executeRaw: jest.fn().mockResolvedValue(0),
      invoicePayment: {
        findFirst: jest.fn().mockResolvedValue({
          id: "p-1",
          invoiceId: "inv-1",
          method: "CASH",
          status: "PAID",
          amount: 1500,
          paidAt: new Date("2026-11-02T15:00:00Z"),
        }),
        update: jest.fn().mockResolvedValue({}),
        count: jest.fn().mockResolvedValue(0),
      },
      advancePayment: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      invoice: {
        findUnique: jest.fn().mockResolvedValue({
          id: "inv-1",
          invoiceNumber: "INV-1",
          customerId: "c-1",
          total: 1500,
          status: "PAID",
          dueDate: null,
          paidAt: new Date(),
          payments: [],
          order: { routeRunId: null, routeRunStopId: null },
        }),
        update: jest.fn().mockResolvedValue({}),
      },
      auditLog: { create: jest.fn().mockResolvedValue({}) },
    };
    const deps = {
      reverseRunAdvancesInTx: jest.fn().mockResolvedValue(0),
      gateway: { emitInvoiceUpdated: jest.fn() },
      commissionEngine: { syncInvoiceCommissionSafe: jest.fn().mockResolvedValue(undefined) },
      tenantId: "t-1",
    };
    const why = {
      reason: "STAFF_VOID",
      actor: { userId: "u-1", impersonatedBy: null, via: "STAFF" },
    };
    const run = () =>
      (voidPaymentInTx as any)(deps, tx, new AfterCommit(), "inv-1", "p-1", null, why);
    return { tx, run };
  }

  it("stamps voidedAt in the same update as the VOID status", async () => {
    const h = harness();
    const before = Date.now();
    await h.run();
    expect(h.tx.invoicePayment.update).toHaveBeenCalledTimes(1);
    const data = h.tx.invoicePayment.update.mock.calls[0][0].data;
    expect(data.status).toBe("VOID");
    expect(data.voidedAt).toBeInstanceOf(Date);
    expect(data.voidedAt.getTime()).toBeGreaterThanOrEqual(before);
  });

  it("voidPaymentInTx stamps voidedById and voidReason with VOID", async () => {
    const h = harness();
    await h.run();
    const data = h.tx.invoicePayment.update.mock.calls[0][0].data;
    expect(data).toMatchObject({ status: "VOID", voidedById: "u-1", voidReason: "STAFF_VOID" });
  });

  it("writes exactly one payment.voided row, with the actor and the reason", async () => {
    const h = harness();
    await h.run();
    const rows = paymentRows(h.tx.auditLog.create);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      tenantId: "t-1",
      action: "payment.voided",
      entityType: "payment",
      entityId: "p-1",
      userId: "u-1",
    });
    expect(rows[0].meta).toMatchObject({
      v: 1,
      via: "STAFF",
      reason: "STAFF_VOID",
      before: { status: "PAID", amount: 1500 },
      after: { status: "VOID" },
      refs: [{ type: "Invoice", id: "inv-1" }],
    });
    expect(typeof rows[0].meta.after.voidedAt).toBe("string");
  });
});

describe("InvoicesService payment writers (H-2)", () => {
  let service: InvoicesService;
  let prisma: ReturnType<typeof createMockPrisma>;

  beforeEach(async () => {
    keptCreditOff(); // W-1899: the staff void opener's kept-credit set is off on a mocked client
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
        { provide: StorageService, useValue: {} },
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
  });

  const payRow = (over: any = {}) => ({
    id: "pay-1",
    invoiceId: "inv-1",
    amount: 30,
    status: "PAID",
    method: "CASH",
    reference: null,
    imageKey: null,
    paidAt: new Date("2026-11-02T15:00:00Z"),
    settledAt: null,
    ...over,
  });
  const invoiceRow = (payments: any[]) => ({
    id: "inv-1",
    invoiceNumber: "INV-1",
    customerId: "c1",
    status: InvoiceStatus.PARTIAL,
    total: 100,
    subtotal: 100,
    dueDate: null,
    paidAt: null,
    orderId: null,
    payments,
    order: { routeRunId: null, routeRunStopId: null },
  });
  const rows = () => paymentRows((prisma as any).auditLog.create);

  it("an edit writes one payment.edited row carrying the before and after amounts", async () => {
    prisma.invoice.findUnique.mockResolvedValue(invoiceRow([payRow()]));
    prisma.invoicePayment.update.mockResolvedValue({});
    prisma.invoice.update.mockResolvedValue(invoiceRow([]));
    await service.updatePayment("inv-1", "pay-1", { amount: 40.005, method: "CASH" } as any, {
      user: TILL_ADMIN,
    });
    expect(rows()).toHaveLength(1);
    expect(rows()[0]).toMatchObject({
      action: "payment.edited",
      entityType: "payment",
      entityId: "pay-1",
      userId: TILL_ADMIN.sub,
    });
    expect(rows()[0].meta).toMatchObject({
      before: { amount: 30 },
      after: { amount: 40.01 },
    });
  });

  it("an edit that sets VOID stamps voidedAt and writes one payment.voided row", async () => {
    prisma.invoicePayment.findFirst.mockResolvedValue(payRow());
    prisma.invoice.findUnique.mockResolvedValue(invoiceRow([payRow()]));
    prisma.invoicePayment.update.mockResolvedValue({});
    prisma.invoice.update.mockResolvedValue(invoiceRow([]));
    await service.updatePayment(
      "inv-1",
      "pay-1",
      { amount: 30, method: "CASH", status: "VOID" } as any,
      { user: TILL_ADMIN },
    );
    const data = (prisma.invoicePayment.update.mock.calls[0][0] as any).data;
    expect(data.status).toBe("VOID");
    expect(data.voidedAt).toBeInstanceOf(Date);
    expect(rows().map((r: any) => r.action)).toEqual(["payment.voided"]);
    expect(rows()[0].meta).toMatchObject({ reason: "STAFF_VOID" });
  });

  it("voidPayment writes exactly one payment.voided row", async () => {
    prisma.invoicePayment.findFirst.mockResolvedValue(payRow());
    prisma.invoicePayment.update.mockResolvedValue({});
    prisma.invoice.findUnique.mockResolvedValue(invoiceRow([payRow()]));
    prisma.invoice.update.mockResolvedValue({});
    await service.voidPayment("inv-1", "pay-1", TILL_ADMIN);
    expect(rows().map((r: any) => r.action)).toEqual(["payment.voided"]);
    expect(rows()[0]).toMatchObject({ entityId: "pay-1", userId: TILL_ADMIN.sub });
  });

  it("a bounce writes one payment.bounced row (bouncedAt, fee) and no voidedAt", async () => {
    const row = payRow({ method: "CHECK", checkStatus: "RECORDED" });
    prisma.invoicePayment.findFirst.mockResolvedValue(row);
    prisma.invoicePayment.updateMany.mockResolvedValue({ count: 1 });
    prisma.invoice.findUnique.mockResolvedValue(invoiceRow([row]));
    prisma.invoiceItem.create.mockResolvedValue({});
    prisma.invoice.update.mockResolvedValue({});
    await service.setCheckStatus(
      "inv-1",
      "pay-1",
      { status: "BOUNCED", nsfFeeAmount: 25 } as any,
      TILL_ADMIN,
    );
    const data = (prisma.invoicePayment.updateMany.mock.calls[0][0] as any).data;
    expect(data.voidedAt).toBeUndefined(); // the bounce writer keeps bouncedAt only (M1-16)
    expect(rows().map((r: any) => r.action)).toEqual(["payment.bounced"]);
    expect(rows()[0].meta).toMatchObject({
      reason: "BOUNCED",
      before: { status: "PAID", checkStatus: "RECORDED" },
      after: { status: "VOID", checkStatus: "BOUNCED", nsfFeeAmount: 25 },
    });
  });

  it("a bounce stamps voidedById and voidReason BOUNCED, no voidedAt", async () => {
    const row = payRow({ method: "CHECK", checkStatus: "RECORDED" });
    prisma.invoicePayment.findFirst.mockResolvedValue(row);
    prisma.invoicePayment.updateMany.mockResolvedValue({ count: 1 });
    prisma.invoice.findUnique.mockResolvedValue(invoiceRow([row]));
    prisma.invoiceItem.create.mockResolvedValue({});
    prisma.invoice.update.mockResolvedValue({});
    await service.setCheckStatus("inv-1", "pay-1", { status: "BOUNCED" } as any, TILL_ADMIN);
    const data = (prisma.invoicePayment.updateMany.mock.calls[0][0] as any).data;
    expect(data).toMatchObject({ voidedById: TILL_ADMIN.sub, voidReason: "BOUNCED" });
    expect(data.voidedAt).toBeUndefined();
  });

  // K2a PR-2 (lead ruling): updatePayment never writes INTO void unstamped. voidThroughOpener runs first and sends a PATCH
  // status VOID on a stored non-VOID row to the stamped writer (voidPaymentInTx) or refuses it (409); withVoidStamp's own
  // into-VOID branch is therefore never the writer. Remove the opener call and this goes red.
  it("a PATCH status VOID on a stored PAID row ends in the stamped write or the 409, never an unstamped one", async () => {
    prisma.invoicePayment.findFirst.mockResolvedValue(payRow()); // the opener reads the stored row
    prisma.invoice.findUnique.mockResolvedValue(invoiceRow([payRow()]));
    prisma.invoicePayment.update.mockResolvedValue({});
    prisma.invoice.update.mockResolvedValue(invoiceRow([]));
    await service.updatePayment(
      "inv-1",
      "pay-1",
      { amount: 30, method: "CASH", status: "VOID" } as any,
      { user: TILL_ADMIN },
    );
    const writes = prisma.invoicePayment.update.mock.calls
      .map(([a]: any[]) => a.data)
      .filter((d: any) => d.status === "VOID");
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({ voidedById: TILL_ADMIN.sub, voidReason: "STAFF_VOID" });
    // a mixed void-and-edit is refused before any write
    prisma.invoicePayment.update.mockClear();
    await expect(
      service.updatePayment(
        "inv-1",
        "pay-1",
        { amount: 31, method: "CASH", status: "VOID" } as any,
        { user: TILL_ADMIN },
      ),
    ).rejects.toMatchObject({ status: 409 });
    expect(prisma.invoicePayment.update).not.toHaveBeenCalled();
  });

  // W-1929: voidThroughOpener reads the row OUTSIDE the transaction. Its read sees VOID (so it steps aside) while a concurrent
  // reopen commits; the locked read then sees PAID. updatePayment must refuse 409 there, before any write, instead of writing
  // VOID unstamped through withVoidStamp and skipping the kept-credit undo and the wallet return.
  it("W-1929: the opener saw VOID, the locked row is PAID: 409, no write into VOID, no wallet or kept-credit call", async () => {
    prisma.invoicePayment.findFirst.mockResolvedValue(payRow({ status: "VOID" })); // the opener's outside read
    prisma.invoice.findUnique.mockResolvedValue(invoiceRow([payRow()])); // the locked read: reopened meanwhile
    prisma.invoicePayment.update.mockResolvedValue({});
    await expect(
      service.updatePayment(
        "inv-1",
        "pay-1",
        { amount: 30, method: "CASH", status: "VOID" } as any,
        { user: TILL_ADMIN },
      ),
    ).rejects.toMatchObject({
      status: 409,
      response: {
        code: "INVOICE_CHANGED_CONCURRENTLY",
        message: "This payment changed while you were editing it. Refresh the page and try again.",
      },
    });
    expect(prisma.invoicePayment.update).not.toHaveBeenCalled();
    expect(prisma.invoicePayment.updateMany).not.toHaveBeenCalled();
    expect(prisma.advancePayment.updateMany).not.toHaveBeenCalled();
    expect(prisma.advancePayment.update).not.toHaveBeenCalled();
    expect(prisma.creditNote.update).not.toHaveBeenCalled();
    expect(prisma.invoice.update).not.toHaveBeenCalled();
  });

  it("an edit into VOID through withVoidStamp dates it only; who and why come from the writer that owns the void", () => {
    const into = withVoidStamp("PAID", { status: "VOID" });
    expect(into.status).toBe("VOID");
    expect((into as any).voidedAt).toBeInstanceOf(Date);
    expect(into).not.toHaveProperty("voidedById");
    expect(into).not.toHaveProperty("voidReason");
  });

  it("a reopen out of VOID clears voidedAt, voidedById and voidReason together; a PAID to PAID edit is untouched", () => {
    expect(withVoidStamp("VOID", { status: "PAID" })).toEqual({
      status: "PAID",
      voidedAt: null,
      voidedById: null,
      voidReason: null,
    });
    expect(withVoidStamp("PAID", { status: "PAID" })).toEqual({ status: "PAID" });
  });

  it("a DEPOSITED check writes no payment row", async () => {
    const row = payRow({ method: "CHECK", checkStatus: "RECORDED" });
    prisma.invoicePayment.findFirst.mockResolvedValue(row);
    prisma.invoicePayment.update.mockResolvedValue({});
    prisma.invoice.findFirst.mockResolvedValue(invoiceRow([row]));
    await service.setCheckStatus("inv-1", "pay-1", { status: "DEPOSITED" } as any, TILL_ADMIN);
    expect(rows()).toEqual([]);
  });
});
