/**
 * SA-1553 + r1 (W-1494, backlog row 28): a STANDARD return's store credit is applied to its own source invoice by
 * processRefund, through the public CreditNotesService.applyToInvoice, in its own transaction after the mint. The apply never
 * fails the refund: an expected refusal logs a warning, anything else logs an error, nothing is rethrown. Only a SENT, VIEWED,
 * PARTIAL or OVERDUE source is applied; a DRAFT source and a zero-invoice (legacy) order make no call. The response carries
 * `creditApplied: { invoiceNumber, applied, balanceDue, kept } | null` (W-1575 D: `kept` read from the note). The money itself is proved on real Postgres in
 * return-paths-w1494.db.spec.ts; this file pins the call, the guards and the logging.
 */
import { Test, TestingModule } from "@nestjs/testing";
import { ConflictException } from "@nestjs/common";
import { ReturnsService } from "./returns.service";
import { PrismaService } from "../prisma/prisma.service";
import { RouteFlowGateway } from "../gateways/routeflow.gateway";
import { RegulatedLedgerService } from "../regulated/regulated-ledger.service";
import { CreditNotesService } from "../credit-notes/credit-notes.service";
import { NumberingService } from "../import/numbering.service";
import { createMockPrisma } from "../testing/prisma-mock";
import { wireStockHelper } from "../inventory/testing/stock-helper-mock";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { SYSTEM_RECORDER } from "../invoices/payment-row-writer";

const SENT_INVOICE = {
  id: "inv-1",
  status: "SENT",
  total: 100,
  taxAmount: 0,
  discount: 0,
  items: [{ productId: "p1", qty: 10, subtotal: 100 }],
};

describe("ReturnsService.processRefund applies the store credit to its own source invoice (SA-1553 + r1)", () => {
  let service: ReturnsService;
  let prisma: ReturnType<typeof createMockPrisma>;
  let creditNotes: { create: jest.Mock; applyToInvoice: jest.Mock };
  let logError: jest.SpyInstance;
  let logWarn: jest.SpyInstance;

  beforeEach(async () => {
    prisma = createMockPrisma();
    wireStockHelper(prisma, { ample: true });
    prisma.return.findFirst.mockResolvedValue({
      id: "ret-1",
      status: "RECEIVED",
      kind: "STANDARD",
    });
    prisma.return.updateMany.mockResolvedValue({ count: 1 });
    creditNotes = {
      create: jest.fn().mockResolvedValue({ id: "cn-1", creditNoteNumber: "CN-1" }),
      applyToInvoice: jest.fn(),
    };
    const mod: TestingModule = await Test.createTestingModule({
      providers: [
        ReturnsService,
        { provide: PrismaService, useValue: prisma },
        { provide: RouteFlowGateway, useValue: { emitReturnCreated: jest.fn() } },
        {
          provide: RegulatedLedgerService,
          useValue: {
            reverseReturnEntries: jest.fn(),
            unreverseReturnEntries: jest.fn(),
            settleRegulatedLedger: jest.fn().mockResolvedValue({ written: 0, amendedPeriod: null }),
          },
        },
        { provide: CreditNotesService, useValue: creditNotes },
        { provide: NumberingService, useValue: { reserveNext: jest.fn() } },
      ],
    }).compile();
    service = mod.get(ReturnsService);
    logError = jest.spyOn((service as any).logger, "error").mockImplementation(() => undefined);
    logWarn = jest.spyOn((service as any).logger, "warn").mockImplementation(() => undefined);
  });

  /** A RECEIVED return of 4 from an order whose only invoice is `invoice` (or none: the legacy order-line fallback). */
  function aReturn(invoice: Record<string, unknown> | null, sourceStatus = "SENT") {
    prisma.return.findUnique.mockResolvedValue({
      id: "ret-1",
      returnNumber: "RET-1",
      kind: "STANDARD",
      status: "RECEIVED",
      customerId: "cust-1",
      items: [{ productId: "p1", qty: 4 }],
      order: {
        orderNumber: "ORD-1",
        invoices: invoice ? [invoice] : [],
        lineItems: [{ productId: "p1", qty: 10, unitPrice: 10, subtotal: 100 }],
      },
    });
    // the apply's own fresh read of the source's status
    prisma.invoice.findUnique.mockResolvedValue(
      invoice ? { id: invoice.id, status: sourceStatus } : null,
    );
  }

  it("applies the minted note to its source with no amount, and returns what the apply did", async () => {
    aReturn(SENT_INVOICE);
    creditNotes.applyToInvoice.mockResolvedValue({
      id: "inv-1",
      invoiceNumber: "INV-1",
      total: 100,
      payments: [
        { amount: 40, method: "CREDIT_NOTE", creditNoteId: "cn-1", status: "PAID" },
        { amount: 5, method: "CREDIT_NOTE", creditNoteId: "cn-other", status: "PAID" },
      ],
    });
    prisma.creditNote.findUnique.mockResolvedValue({ amount: 40, amountUsed: 40 });
    const res: any = await service.processRefund("ret-1");
    expect(creditNotes.applyToInvoice).toHaveBeenCalledWith("cn-1", "inv-1", SYSTEM_RECORDER);
    expect(res.creditApplied).toEqual({
      invoiceNumber: "INV-1",
      applied: 40,
      balanceDue: 55,
      kept: 0,
    });
    expect(res.creditNoteId).toBe("cn-1");
  });

  // W-1575 D (R-509): the toast's "kept as credit" figure is the note's own remaining credit, read on the server after the
  // apply, never refund minus applied worked out on a client.
  it("REG-W1575-D creditApplied.kept is the note's remaining credit after the apply", async () => {
    aReturn(SENT_INVOICE);
    creditNotes.applyToInvoice.mockResolvedValue({
      invoiceNumber: "INV-1",
      total: 100,
      payments: [{ amount: 30, method: "CREDIT_NOTE", creditNoteId: "cn-1", status: "PAID" }],
    });
    prisma.creditNote.findUnique.mockResolvedValue({ amount: 40, amountUsed: 30 });
    const res: any = await service.processRefund("ret-1");
    expect(res.creditApplied).toEqual({
      invoiceNumber: "INV-1",
      applied: 30,
      balanceDue: 70,
      kept: 10,
    });
  });

  // #4700 R-563: `kept` goes through creditNoteRemaining (SA-1208 D7), so a note VOID or expired when it is read shows
  // 0 kept, never amount - amountUsed.
  it.each([
    ["VOID", { status: "VOID", expiresAt: null }],
    ["expired", { status: "ISSUED", expiresAt: new Date("2020-01-01T00:00:00Z") }],
  ])("REG-W1575-D a %s note shows 0 kept as credit", async (_label, state) => {
    aReturn(SENT_INVOICE);
    creditNotes.applyToInvoice.mockResolvedValue({
      invoiceNumber: "INV-1",
      total: 100,
      payments: [{ amount: 30, method: "CREDIT_NOTE", creditNoteId: "cn-1", status: "PAID" }],
    });
    prisma.creditNote.findUnique.mockResolvedValue({ amount: 40, amountUsed: 30, ...state });
    const res: any = await service.processRefund("ret-1");
    expect(res.creditApplied.kept).toBe(0);
    expect(prisma.creditNote.findUnique.mock.calls.at(-1)[0].select).toMatchObject({
      status: true,
      expiresAt: true,
    });
  });

  // #4700 R-592 M1: the apply has committed, so a failed kept read never turns it into "not applied".
  it("REG-W1575-D a failed note read after the apply keeps creditApplied, with 0 kept and a warning", async () => {
    aReturn(SENT_INVOICE);
    creditNotes.applyToInvoice.mockResolvedValue({
      invoiceNumber: "INV-1",
      total: 100,
      payments: [{ amount: 30, method: "CREDIT_NOTE", creditNoteId: "cn-1", status: "PAID" }],
    });
    prisma.creditNote.findUnique.mockRejectedValue(new Error("connection reset"));
    const res: any = await service.processRefund("ret-1");
    expect(res.creditApplied).toEqual({
      invoiceNumber: "INV-1",
      applied: 30,
      balanceDue: 70,
      kept: 0,
    });
    expect(logError).not.toHaveBeenCalled();
    expect(logWarn).toHaveBeenCalledWith(
      expect.stringContaining("kept-as-credit figure was not read"),
    );
  });

  // W-1575 B (R-508): a VOID or WRITTEN_OFF source is never auto-applied and the credit stays store credit. A source closed
  // between the claim and the apply's own fresh read is the live case: the note is minted and kept.
  it.each(["VOID", "WRITTEN_OFF"])(
    "W-1575 B pin: a source read %s at apply time gets no apply; the note stays store credit",
    async (atApply) => {
      aReturn(SENT_INVOICE, atApply);
      const res: any = await service.processRefund("ret-1");
      expect(creditNotes.applyToInvoice).not.toHaveBeenCalled();
      expect(res.creditApplied).toBeNull();
      expect(logError).not.toHaveBeenCalled();
    },
  );

  // A source already VOID or WRITTEN_OFF when the return is read is not a billed basis (CREDIT_SOURCE_EXCLUDED), so the
  // refund is refused before any mint and nothing can reach the apply.
  it.each(["VOID", "WRITTEN_OFF"])(
    "W-1575 B pin: a source already %s is refused before the mint, never applied",
    async (status) => {
      aReturn({ ...SENT_INVOICE, status }, status);
      await expect(service.processRefund("ret-1")).rejects.toThrow(/Nothing billed/);
      expect(creditNotes.create).not.toHaveBeenCalled();
      expect(creditNotes.applyToInvoice).not.toHaveBeenCalled();
    },
  );

  it("W-1575 B pin: a source read as VOID still mints the store credit (only the apply is skipped)", async () => {
    aReturn(SENT_INVOICE, "VOID");
    const res: any = await service.processRefund("ret-1");
    expect(creditNotes.create).toHaveBeenCalledTimes(1);
    expect(res.creditNoteId).toBe("cn-1");
  });

  it.each(["SENT", "VIEWED", "PARTIAL", "OVERDUE"])("a %s source is applied", async (status) => {
    aReturn({ ...SENT_INVOICE, status }, status);
    creditNotes.applyToInvoice.mockResolvedValue({
      invoiceNumber: "INV-1",
      total: 100,
      payments: [{ amount: 40, method: "CREDIT_NOTE", creditNoteId: "cn-1", status: "PAID" }],
    });
    await service.processRefund("ret-1");
    expect(creditNotes.applyToInvoice).toHaveBeenCalledTimes(1);
  });

  it("r1: a DRAFT source makes no call, logs nothing and returns creditApplied null", async () => {
    aReturn({ ...SENT_INVOICE, status: "DRAFT" }, "DRAFT");
    const res: any = await service.processRefund("ret-1");
    expect(creditNotes.applyToInvoice).not.toHaveBeenCalled();
    expect(res.creditApplied).toBeNull();
    expect(logWarn).not.toHaveBeenCalled();
    expect(logError).not.toHaveBeenCalled();
  });

  it("red 6: a zero-invoice (legacy) order makes no apply call", async () => {
    aReturn(null);
    const res: any = await service.processRefund("ret-1");
    expect(creditNotes.create).toHaveBeenCalledTimes(1);
    expect(creditNotes.create.mock.calls[0][0].invoiceId).toBeUndefined();
    expect(creditNotes.applyToInvoice).not.toHaveBeenCalled();
    expect(res.creditApplied).toBeNull();
  });

  it("red 5: an unexpected apply error never fails the refund: REFUNDED with its note, an error logged, nothing rethrown", async () => {
    aReturn(SENT_INVOICE);
    creditNotes.applyToInvoice.mockRejectedValue(new Error("connection reset"));
    const res: any = await service.processRefund("ret-1");
    expect(res.creditNoteId).toBe("cn-1");
    expect(res.creditApplied).toBeNull();
    // the claim is never compensated back to RECEIVED: the mint landed
    expect(prisma.return.updateMany).toHaveBeenCalledTimes(1);
    expect(logError).toHaveBeenCalledTimes(1);
    expect(String(logError.mock.calls[0][0])).toMatch(/ret-1.*cn-1|cn-1.*ret-1/);
    expect(logWarn).not.toHaveBeenCalled();
  });

  it.each([
    API_ERROR_CODES.ORDER_REVIEW_REQUIRED,
    API_ERROR_CODES.CREDIT_NOTE_NOTHING_TO_APPLY,
    API_ERROR_CODES.CREDIT_NOTE_NOT_APPLICABLE,
    API_ERROR_CODES.CREDIT_NOTE_INVOICE_NOT_APPLICABLE,
  ])(
    "an expected refusal (%s) logs a warning, not an error, and the refund succeeds",
    async (code) => {
      aReturn(SENT_INVOICE);
      creditNotes.applyToInvoice.mockRejectedValue(new ConflictException({ code, message: "no" }));
      const res: any = await service.processRefund("ret-1");
      expect(res.creditApplied).toBeNull();
      expect(logWarn).toHaveBeenCalledTimes(1);
      expect(String(logWarn.mock.calls[0][0])).toMatch(/ret-1.*cn-1|cn-1.*ret-1/);
      expect(logError).not.toHaveBeenCalled();
    },
  );

  it("a recorded refund (EXTERNAL_REFUND) mints nothing and applies nothing", async () => {
    aReturn({ ...SENT_INVOICE, payments: [{ amount: 100, status: "PAID", method: "CASH" }] });
    prisma.invoice.findMany.mockImplementation(async ({ where }: any) =>
      where?.id?.in
        ? [{ ...SENT_INVOICE, payments: [{ amount: 100, status: "PAID", method: "CASH" }] }]
        : [{ id: "inv-1", total: 100 }],
    );
    await service
      .processRefund("ret-1", { method: "EXTERNAL_REFUND" } as any)
      .catch(() => undefined);
    expect(creditNotes.create).not.toHaveBeenCalled();
    expect(creditNotes.applyToInvoice).not.toHaveBeenCalled();
  });
});
