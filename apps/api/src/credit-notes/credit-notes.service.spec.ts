jest.mock("../common/db-locks", () => ({
  ...jest.requireActual("../common/db-locks"),
  withAdvisoryLock: jest.fn(async (_opts: unknown, fn: () => Promise<unknown>) => ({
    acquired: true,
    value: await fn(),
  })),
}));
import { Test } from "@nestjs/testing";
import { TEST_RECORDER } from "../common/testing/test-recorder";
import { BadRequestException, ConflictException, NotFoundException } from "@nestjs/common";
import { CreditNotesService } from "./credit-notes.service";
import { codeOf } from "./credit-note-errors";
import { API_ERROR_CODES as CODES } from "../common/api-error-codes";
import { PrismaService } from "../prisma/prisma.service";
import { RouteFlowGateway } from "../gateways/routeflow.gateway";
import { RegulatedLedgerService } from "../regulated/regulated-ledger.service";
import { CommissionEngineService } from "../sales-agents/commission-engine.service";
import { NumberingService } from "../import/numbering.service";
import { createMockPrisma } from "../testing/prisma-mock";
import { LockTimeoutError, withAdvisoryLock } from "../common/db-locks";

describe("CreditNotesService — W5c regulated reversal", () => {
  let service: CreditNotesService;
  let prisma: ReturnType<typeof createMockPrisma>;
  let ledger: {
    reverseCreditNoteEntries: jest.Mock;
    unreverseCreditNoteEntries: jest.Mock;
    settleRegulatedLedger: jest.Mock;
  };
  let gateway: { emitCreditNoteCreated: jest.Mock; emitCreditNoteVoided: jest.Mock };

  beforeEach(async () => {
    prisma = createMockPrisma();
    ledger = {
      reverseCreditNoteEntries: jest.fn().mockResolvedValue(undefined),
      unreverseCreditNoteEntries: jest.fn().mockResolvedValue(undefined),
      settleRegulatedLedger: jest.fn().mockResolvedValue({ written: 0, amendedPeriod: null }),
    };
    gateway = { emitCreditNoteCreated: jest.fn(), emitCreditNoteVoided: jest.fn() };
    const mod = await Test.createTestingModule({
      providers: [
        CreditNotesService,
        { provide: PrismaService, useValue: prisma },
        { provide: RouteFlowGateway, useValue: gateway },
        { provide: RegulatedLedgerService, useValue: ledger },
        {
          provide: CommissionEngineService,
          useValue: {
            syncInvoiceCommissionSafe: jest.fn().mockResolvedValue(undefined),
            syncOrderInvoices: jest.fn().mockResolvedValue(undefined),
            removeInvoiceCommission: jest.fn().mockResolvedValue(undefined),
          },
        },
        // Harness: CreditNotesService injects NumberingService (B267/B269);
        // these suites never exercise a mint, so the mock only satisfies DI.
        {
          provide: NumberingService,
          useValue: { reserveNext: jest.fn().mockResolvedValue("CN-2026-0001") },
        },
      ],
    }).compile();
    service = mod.get(CreditNotesService);
    prisma.creditNote.findFirst.mockResolvedValue(null); // nextCnNumber → CN-…-0001
    // REG-B267-E: create() now reads the customer through the tenant-scoped
    // `forTenant().customer.findFirst` BEFORE reserving a number, so every
    // create-path test needs an in-tenant customer to get past that gate.
    prisma.customer.findFirst.mockResolvedValue({ id: "c1", businessName: "Acme Retail" });
    prisma.creditNote.create.mockImplementation((args: any) =>
      Promise.resolve({ id: "cn-1", ...args.data, customer: {} }),
    );
  });

  const invoiceWith = (items: any[]) => ({ total: 100, customerId: "c1", items });

  it("reverses the ledger ONLY for an explicitly credited regulated line (line linkage)", async () => {
    prisma.invoice.findFirst.mockResolvedValue(
      invoiceWith([
        { id: "ii-1", subtotal: 30, qty: 3, trackedCategoryId: "cat-A", categoryTaxAmount: 6 },
        { id: "ii-2", subtotal: 70, qty: 7, trackedCategoryId: null, categoryTaxAmount: 0 },
      ]),
    );
    prisma.creditNote.aggregate.mockResolvedValue({ _sum: { amount: 0 } });

    // Operator credits the regulated line in full ($30). The non-regulated line is untouched.
    await service.create({
      customerId: "c1",
      invoiceId: "inv-1",
      amount: 30,
      items: [{ invoiceItemId: "ii-1", amount: 30 }],
    });

    const itemsData = prisma.creditNoteItem.createMany.mock.calls[0][0].data;
    expect(itemsData).toHaveLength(1); // only the regulated line gets a CreditNoteItem
    expect(itemsData[0]).toMatchObject({
      creditNoteId: "cn-1",
      tenantId: "test-tenant",
      trackedCategoryId: "cat-A",
      amount: 30,
      qty: 3,
      categoryTax: 6,
    });
    expect(ledger.reverseCreditNoteEntries).toHaveBeenCalledWith(
      expect.objectContaining({ creditNoteId: "cn-1" }),
    );
  });

  it("does NOT reverse the regulated ledger for a lump-sum credit with no line linkage", async () => {
    prisma.invoice.findFirst.mockResolvedValue(
      invoiceWith([
        { id: "ii-1", subtotal: 100, qty: 10, trackedCategoryId: "cat-A", categoryTaxAmount: 0 },
      ]),
    );
    prisma.creditNote.aggregate.mockResolvedValue({ _sum: { amount: 0 } });
    await service.create({ customerId: "c1", invoiceId: "inv-1", amount: 40 }); // no items
    expect(prisma.creditNoteItem.createMany).not.toHaveBeenCalled();
    expect(ledger.reverseCreditNoteEntries).not.toHaveBeenCalled();
  });

  it("SA-311: crediting only a NON-regulated line persists its CreditNoteItem but never reverses regulated excise", async () => {
    prisma.invoice.findFirst.mockResolvedValue(
      invoiceWith([
        { id: "ii-reg", subtotal: 50, qty: 5, trackedCategoryId: "cat-A", categoryTaxAmount: 0 },
        { id: "ii-std", subtotal: 50, qty: 5, trackedCategoryId: null, categoryTaxAmount: 0 },
      ]),
    );
    prisma.creditNote.aggregate.mockResolvedValue({ _sum: { amount: 0 } });
    await service.create({
      customerId: "c1",
      invoiceId: "inv-1",
      amount: 50,
      items: [{ invoiceItemId: "ii-std", amount: 50 }], // credit the candy, not the tobacco
    });
    // SA-311 (#2181): the ordinary line keeps its line link (insights attribution + the
    // cumulative per-line cap read it) ...
    const itemsData = prisma.creditNoteItem.createMany.mock.calls[0][0].data;
    expect(itemsData).toEqual([
      expect.objectContaining({
        creditNoteId: "cn-1",
        tenantId: "test-tenant",
        invoiceItemId: "ii-std",
        trackedCategoryId: null,
        amount: 50,
      }),
    ]);
    // ... and the regulated ledger is untouched, exactly as before.
    expect(ledger.reverseCreditNoteEntries).not.toHaveBeenCalled();
  });

  it("SA-311: a mixed credit persists an item for EVERY referenced line and reverses the ledger once", async () => {
    prisma.invoice.findFirst.mockResolvedValue(
      invoiceWith([
        { id: "ii-reg", subtotal: 50, qty: 5, trackedCategoryId: "cat-A", categoryTaxAmount: 5 },
        { id: "ii-std", subtotal: 50, qty: 5, trackedCategoryId: null, categoryTaxAmount: 0 },
      ]),
    );
    prisma.creditNote.aggregate.mockResolvedValue({ _sum: { amount: 0 } });
    await service.create({
      customerId: "c1",
      invoiceId: "inv-1",
      amount: 60,
      items: [
        { invoiceItemId: "ii-reg", amount: 20 },
        { invoiceItemId: "ii-std", amount: 40 },
      ],
    });
    const itemsData = prisma.creditNoteItem.createMany.mock.calls[0][0].data;
    expect(itemsData.map((i: any) => [i.invoiceItemId, i.trackedCategoryId, i.amount])).toEqual([
      ["ii-reg", "cat-A", 20],
      ["ii-std", null, 40],
    ]);
    expect(prisma.creditNoteItem.createMany).toHaveBeenCalledTimes(1);
    expect(ledger.reverseCreditNoteEntries).toHaveBeenCalledTimes(1);
  });

  it("rejects line amounts that do not reconcile to the credit-note total", async () => {
    prisma.invoice.findFirst.mockResolvedValue(
      invoiceWith([
        { id: "ii-1", subtotal: 30, qty: 3, trackedCategoryId: "cat-A", categoryTaxAmount: 0 },
      ]),
    );
    prisma.creditNote.aggregate.mockResolvedValue({ _sum: { amount: 0 } });
    await expect(
      service.create({
        customerId: "c1",
        invoiceId: "inv-1",
        amount: 30,
        items: [{ invoiceItemId: "ii-1", amount: 20 }], // 20 != 30
      }),
    ).rejects.toThrow(/must sum to the credit memo amount/);
  });

  it("rejects a credit line that is not on the source invoice", async () => {
    prisma.invoice.findFirst.mockResolvedValue(
      invoiceWith([
        { id: "ii-1", subtotal: 30, qty: 3, trackedCategoryId: "cat-A", categoryTaxAmount: 0 },
      ]),
    );
    prisma.creditNote.aggregate.mockResolvedValue({ _sum: { amount: 0 } });
    await expect(
      service.create({
        customerId: "c1",
        invoiceId: "inv-1",
        amount: 10,
        items: [{ invoiceItemId: "ii-nope", amount: 10 }],
      }),
    ).rejects.toThrow(/not on invoice/);
  });

  it("merges duplicate line references and REJECTS when the combined amount exceeds the line", async () => {
    // Two-line, $200 invoice so the header cap passes and the MERGED per-line cap is
    // what rejects the over-credit (the exact duplicate-invoiceItemId over-reversal vector).
    prisma.invoice.findFirst.mockResolvedValue({
      total: 200,
      customerId: "c1",
      items: [
        { id: "ii-1", subtotal: 100, qty: 10, trackedCategoryId: "cat-A", categoryTaxAmount: 0 },
        { id: "ii-2", subtotal: 100, qty: 10, trackedCategoryId: null, categoryTaxAmount: 0 },
      ],
    });
    prisma.creditNote.aggregate.mockResolvedValue({ _sum: { amount: 0 } });
    await expect(
      service.create({
        customerId: "c1",
        invoiceId: "inv-1",
        amount: 180, // 0 + 180 <= 200 header cap OK
        items: [
          { invoiceItemId: "ii-1", amount: 90 },
          { invoiceItemId: "ii-1", amount: 90 }, // merged 180 > line ii-1 subtotal 100
        ],
      }),
    ).rejects.toThrow(/exceeds invoice line subtotal/);
  });

  it("REJECTS a credit that exceeds a line's subtotal CUMULATIVELY across separate notes", async () => {
    // Two-line, $200 invoice: ii-1 already fully credited ($100) by an earlier note, ii-2
    // untouched. A new $100 credit of ii-1 passes the header cap ($100 prior + $100 = $200
    // ≤ $200, since ii-2's slack absorbs it) but must be rejected by the per-line cumulative
    // cap — otherwise ii-1 is credited $200 against a $100 subtotal (over-refund/over-reverse).
    prisma.invoice.findFirst.mockResolvedValue({
      total: 200,
      customerId: "c1",
      items: [
        { id: "ii-1", subtotal: 100, qty: 10, trackedCategoryId: "cat-A", categoryTaxAmount: 0 },
        { id: "ii-2", subtotal: 100, qty: 10, trackedCategoryId: null, categoryTaxAmount: 0 },
      ],
    });
    prisma.creditNoteItem.findMany.mockResolvedValue([{ invoiceItemId: "ii-1", amount: 100 }]); // ii-1 already fully credited
    await expect(
      service.create({
        customerId: "c1",
        invoiceId: "inv-1",
        amount: 100,
        items: [{ invoiceItemId: "ii-1", amount: 100 }],
      }),
    ).rejects.toThrow(/plus prior credits.*would exceed invoice line subtotal/);
  });

  describe("SA-401a: the per-line QTY cap is cumulative too (base pieces)", () => {
    // One ordinary line: 5 pieces for $50. An earlier note credited $10 for 4 pieces.
    const arrange = () => {
      prisma.invoice.findFirst.mockResolvedValue(
        invoiceWith([
          { id: "ii-std", subtotal: 50, qty: 5, trackedCategoryId: null, categoryTaxAmount: 0 },
        ]),
      );
      prisma.creditNoteItem.findMany.mockResolvedValue([
        { invoiceItemId: "ii-std", amount: 10, qty: 4 },
      ]);
    };

    it("a second credit whose qty would exceed the line qty is a 400, though its amount alone passes", async () => {
      arrange();
      await expect(
        service.create({
          customerId: "c1",
          invoiceId: "inv-1",
          amount: 10, // $10 + prior $10 = $20 <= $50: the amount cap would pass
          items: [{ invoiceItemId: "ii-std", amount: 10, qty: 2 }], // 4 + 2 = 6 > 5 pieces
        }),
      ).rejects.toThrow(/plus prior credited qty \(4\) would exceed invoice line qty \(5\)/);
      expect(prisma.creditNoteItem.createMany).not.toHaveBeenCalled();
    });

    it("a qty exactly reaching the line qty passes", async () => {
      arrange();
      await service.create({
        customerId: "c1",
        invoiceId: "inv-1",
        amount: 10,
        items: [{ invoiceItemId: "ii-std", amount: 10, qty: 1 }], // 4 + 1 = 5
      });
      const itemsData = prisma.creditNoteItem.createMany.mock.calls[0][0].data;
      expect(itemsData.map((i: any) => i.qty)).toEqual([1]);
    });

    // #2245 Opus BLOCK: an amount-only credit (no qty — the web picker) defaults its qty to
    // round3(line.qty × fraction), and those roundings accumulate. The default is clamped to the
    // line's remaining qty, and the credit that CLOSES the line's amount takes exactly the rest.
    describe("amount-only default qty never trips the qty cap (#2245)", () => {
      const arrangeThirds = (prior: { amount: number; qty: number }[]) => {
        prisma.invoice.findFirst.mockResolvedValue(
          invoiceWith([
            { id: "ii-3", subtotal: 3, qty: 2, trackedCategoryId: null, categoryTaxAmount: 0 },
          ]),
        );
        prisma.creditNoteItem.findMany.mockResolvedValue(
          prior.map((p) => ({ invoiceItemId: "ii-3", ...p })),
        );
      };
      const qtys = () =>
        prisma.creditNoteItem.createMany.mock.calls[0][0].data.map((i: any) => i.qty);

      it("the credit that closes the line takes exactly the remaining qty (0.667 + 0.667 + 0.666 = 2)", async () => {
        arrangeThirds([
          { amount: 1, qty: 0.667 },
          { amount: 1, qty: 0.667 },
        ]);
        await service.create({
          customerId: "c1",
          invoiceId: "inv-1",
          amount: 1,
          items: [{ invoiceItemId: "ii-3", amount: 1 }],
        });
        expect(qtys()).toEqual([0.666]);
      });

      it("a non-closing default is clamped to what is left, never above it", async () => {
        // Earlier explicit credit took 1.9 of 2 pieces for 1.00; this 1.00 (not closing: 2 of 3)
        // would default to 0.667 — clamped to the 0.1 left.
        arrangeThirds([{ amount: 1, qty: 1.9 }]);
        await service.create({
          customerId: "c1",
          invoiceId: "inv-1",
          amount: 1,
          items: [{ invoiceItemId: "ii-3", amount: 1 }],
        });
        expect(qtys()).toEqual([0.1]);
      });

      it("an EXPLICIT qty is still capped strictly", async () => {
        arrangeThirds([{ amount: 1, qty: 1.9 }]);
        await expect(
          service.create({
            customerId: "c1",
            invoiceId: "inv-1",
            amount: 1,
            items: [{ invoiceItemId: "ii-3", amount: 1, qty: 0.5 }],
          }),
        ).rejects.toThrow(/would exceed invoice line qty \(2\)/);
      });
    });

    it("the default qty (line.qty x amount fraction) is unchanged", async () => {
      prisma.invoice.findFirst.mockResolvedValue(
        invoiceWith([
          { id: "ii-std", subtotal: 50, qty: 5, trackedCategoryId: null, categoryTaxAmount: 0 },
        ]),
      );
      prisma.creditNote.aggregate.mockResolvedValue({ _sum: { amount: 0 } });
      await service.create({
        customerId: "c1",
        invoiceId: "inv-1",
        amount: 20,
        items: [{ invoiceItemId: "ii-std", amount: 20 }], // 20/50 of 5 pieces = 2
      });
      const itemsData = prisma.creditNoteItem.createMany.mock.calls[0][0].data;
      expect(itemsData.map((i: any) => i.qty)).toEqual([2]);
    });
  });

  it("merges duplicate line references into a single CreditNoteItem when within the line", async () => {
    prisma.invoice.findFirst.mockResolvedValue(
      invoiceWith([
        { id: "ii-1", subtotal: 100, qty: 10, trackedCategoryId: "cat-A", categoryTaxAmount: 0 },
      ]),
    );
    prisma.creditNote.aggregate.mockResolvedValue({ _sum: { amount: 0 } });
    await service.create({
      customerId: "c1",
      invoiceId: "inv-1",
      amount: 80,
      items: [
        { invoiceItemId: "ii-1", amount: 30 },
        { invoiceItemId: "ii-1", amount: 50 },
      ],
    });
    const itemsData = prisma.creditNoteItem.createMany.mock.calls[0][0].data;
    expect(itemsData).toHaveLength(1); // merged into one line
    expect(itemsData[0]).toMatchObject({ invoiceItemId: "ii-1", amount: 80, qty: 8 }); // 80/100 * 10
  });

  it("does NOT touch the ledger for a standalone credit note (no source invoice)", async () => {
    await service.create({ customerId: "c1", amount: 25 });
    expect(prisma.creditNoteItem.createMany).not.toHaveBeenCalled();
    expect(ledger.reverseCreditNoteEntries).not.toHaveBeenCalled();
  });

  it("rejects a credit that would exceed the invoice total", async () => {
    prisma.invoice.findFirst.mockResolvedValue({ total: 100, customerId: "c1", items: [] });
    prisma.creditNote.findMany.mockResolvedValue([{ amount: 80 }]); // 80 already credited
    await expect(
      service.create({ customerId: "c1", invoiceId: "inv-1", amount: 30 }),
    ).rejects.toThrow(/exceed invoice total/);
  });
});

describe("CreditNotesService — P5-13 apply-math + auto-apply", () => {
  let service: CreditNotesService;
  let prisma: ReturnType<typeof createMockPrisma>;

  beforeEach(async () => {
    prisma = createMockPrisma();
    // SA-436 (#2401): these pins describe the sweep with the tenant switch ON (it defaults OFF).
    (prisma.tenantConfig.findUnique as jest.Mock).mockResolvedValue({
      creditAutoApplyOnSend: true,
    });
    const mod = await Test.createTestingModule({
      providers: [
        CreditNotesService,
        { provide: PrismaService, useValue: prisma },
        { provide: RouteFlowGateway, useValue: { emitCreditNoteCreated: jest.fn() } },
        {
          provide: RegulatedLedgerService,
          useValue: {
            reverseCreditNoteEntries: jest.fn().mockResolvedValue(undefined),
            unreverseCreditNoteEntries: jest.fn().mockResolvedValue(undefined),
            settleRegulatedLedger: jest.fn().mockResolvedValue({ written: 0, amendedPeriod: null }),
          },
        },
        {
          provide: CommissionEngineService,
          useValue: {
            syncInvoiceCommissionSafe: jest.fn().mockResolvedValue(undefined),
            syncOrderInvoices: jest.fn().mockResolvedValue(undefined),
            removeInvoiceCommission: jest.fn().mockResolvedValue(undefined),
          },
        },
        // Harness: CreditNotesService injects NumberingService (B267/B269);
        // these suites never exercise a mint, so the mock only satisfies DI.
        {
          provide: NumberingService,
          useValue: { reserveNext: jest.fn().mockResolvedValue("CN-2026-0001") },
        },
      ],
    }).compile();
    service = mod.get(CreditNotesService);
  });

  // B921 (owner rule: no raw server strings): every Apply refusal carries a closed CREDIT_NOTE_* `body.code`
  // the web copy keys on. A bare-string BadRequest has no code, so the client had to show the server message.
  describe("applyToInvoice refusals carry a body.code (B921)", () => {
    const cn = (over: Record<string, unknown> = {}) => ({
      id: "cn-r1",
      creditNoteNumber: "CN-2026-0011",
      amount: 100,
      amountUsed: 0,
      status: "ISSUED",
      customerId: "c1",
      expiresAt: null,
      appliedAt: null,
      appliedToInvoiceId: null,
      autoApplied: false,
      ...over,
    });
    const inv = (over: Record<string, unknown> = {}) => ({
      id: "inv-r1",
      customerId: "c1",
      total: 50,
      dueDate: null,
      status: "SENT",
      payments: [],
      ...over,
    });
    const refusal = async () => {
      try {
        await service.applyToInvoice("cn-r1", "inv-r1", TEST_RECORDER);
      } catch (e) {
        return e;
      }
      throw new Error("expected applyToInvoice to refuse");
    };

    it("an APPLIED or VOID note is NOT_APPLICABLE", async () => {
      prisma.creditNote.findUnique.mockResolvedValue(cn({ status: "APPLIED" }));
      const e = await refusal();
      expect(e).toBeInstanceOf(BadRequestException);
      expect(codeOf(e)).toBe(CODES.CREDIT_NOTE_NOT_APPLICABLE);
    });

    it("an expired note is EXPIRED", async () => {
      prisma.creditNote.findUnique.mockResolvedValue(
        cn({ expiresAt: new Date(Date.now() - 1000) }),
      );
      expect(codeOf(await refusal())).toBe(CODES.CREDIT_NOTE_EXPIRED);
    });

    it("an invoice that takes no credit (PAID) is INVOICE_NOT_APPLICABLE", async () => {
      prisma.creditNote.findUnique.mockResolvedValue(cn());
      prisma.invoice.findUnique.mockResolvedValue(inv({ status: "PAID" }));
      expect(codeOf(await refusal())).toBe(CODES.CREDIT_NOTE_INVOICE_NOT_APPLICABLE);
    });

    it("a note and an invoice of different customers are CUSTOMER_MISMATCH", async () => {
      prisma.creditNote.findUnique.mockResolvedValue(cn());
      prisma.invoice.findUnique.mockResolvedValue(inv({ customerId: "c2" }));
      expect(codeOf(await refusal())).toBe(CODES.CREDIT_NOTE_CUSTOMER_MISMATCH);
    });

    it("a note with no balance left is NOTHING_TO_APPLY", async () => {
      prisma.creditNote.findUnique.mockResolvedValue(cn({ amountUsed: 100 }));
      prisma.invoice.findUnique.mockResolvedValue(inv());
      expect(codeOf(await refusal())).toBe(CODES.CREDIT_NOTE_NOTHING_TO_APPLY);
    });

    it("the staff-facing message stays for logs and API callers", async () => {
      prisma.creditNote.findUnique.mockResolvedValue(cn({ status: "VOID" }));
      const e = (await refusal()) as BadRequestException;
      expect(JSON.stringify(e.getResponse())).toContain("not available for application");
    });
  });

  it("applyToInvoice: partial apply is roundMoney'd, excludes VOID payments from the paid-sum, stays ISSUED, appliedAt stamped", async () => {
    prisma.creditNote.findUnique.mockResolvedValue({
      id: "cn-p1",
      creditNoteNumber: "CN-2026-0010",
      amount: 100,
      amountUsed: 0,
      status: "ISSUED",
      customerId: "c1",
      expiresAt: null,
      appliedAt: null,
      appliedToInvoiceId: null,
      autoApplied: false,
    });
    prisma.invoice.findUnique.mockResolvedValue({
      id: "inv-p1",
      customerId: "c1",
      total: 1,
      dueDate: null,
      status: "SENT",
      payments: [
        { amount: 0.1, status: "PAID" },
        { amount: 0.2, status: "PAID" },
        // P5-12: a bounced check (VOID) must NOT count as paid.
        { amount: 999, status: "VOID" },
      ],
    });

    await service.applyToInvoice("cn-p1", "inv-p1", TEST_RECORDER);

    // alreadyPaid = roundMoney(0.1 + 0.2) = 0.3 (float-drift-safe), VOID excluded.
    // invoiceBalance = roundMoney(1 - 0.3) = 0.7; cnRemaining (100) is not the binding
    // constraint, so applyAmount clamps to the invoice balance.
    expect(prisma.invoicePayment.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          invoiceId: "inv-p1",
          amount: 0.7,
          method: "CREDIT_NOTE",
          creditNoteId: "cn-p1",
        }),
      }),
    );

    const cnUpdate = prisma.creditNote.update.mock.calls[0][0];
    expect(cnUpdate.data.amountUsed).toBe(0.7);
    expect(cnUpdate.data.status).toBe("ISSUED"); // 0.7 << 100 remaining, stays open
    expect(cnUpdate.data.appliedAt).toBeInstanceOf(Date);
    expect(cnUpdate.data.autoApplied).toBe(false); // manual apply, no opts.autoApplied
  });

  // PR-2 (check-payments B1 hardening, N4): invoiceBalance/applyAmount moved from
  // (total - sumConfirmed) to remainingCapacity() (total - sumNotVoid) — a DRAFT
  // sibling (e.g. an unconfirmed bank-reconciliation import row) now also reserves
  // capacity, so a credit note can no longer be applied on top of it past what the
  // invoice can actually hold once that DRAFT confirms.
  it("applyToInvoice: a DRAFT sibling payment reserves capacity too (PR-2 REG)", async () => {
    prisma.creditNote.findUnique.mockResolvedValue({
      id: "cn-draft-cap",
      creditNoteNumber: "CN-2026-0012",
      amount: 100,
      amountUsed: 0,
      status: "ISSUED",
      customerId: "c1",
      expiresAt: null,
      appliedAt: null,
      appliedToInvoiceId: null,
      autoApplied: false,
    });
    prisma.invoice.findUnique.mockResolvedValue({
      id: "inv-draft-cap",
      customerId: "c1",
      total: 1,
      dueDate: null,
      status: "SENT",
      payments: [
        { amount: 0.1, status: "PAID" },
        // Before PR-2: this DRAFT row reserved nothing, so invoiceBalance was 0.9.
        // After PR-2: it reserves its $0.2 too, leaving only 0.7.
        { amount: 0.2, status: "DRAFT" },
      ],
    });

    await service.applyToInvoice("cn-draft-cap", "inv-draft-cap", TEST_RECORDER);

    expect(prisma.invoicePayment.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ amount: 0.7, method: "CREDIT_NOTE" }),
      }),
    );
  });

  // PR-2 review (routeflow-Lead, 2026-09-16) REG: the status recompute must stay
  // CONFIRMED-basis, never the DRAFT-inclusive capacity figure — applying a $40
  // credit on top of a $60 DRAFT sibling must NOT flip a $100 invoice to PAID.
  it("applyToInvoice: a DRAFT sibling does not fund the recomputed status (PR-2 REG)", async () => {
    prisma.creditNote.findUnique.mockResolvedValue({
      id: "cn-status-draft",
      creditNoteNumber: "CN-2026-0013",
      amount: 100,
      amountUsed: 0,
      status: "ISSUED",
      customerId: "c1",
      expiresAt: null,
      appliedAt: null,
      appliedToInvoiceId: null,
      autoApplied: false,
    });
    prisma.invoice.findUnique.mockResolvedValue({
      id: "inv-status-draft",
      customerId: "c1",
      total: 100,
      dueDate: null,
      status: "SENT",
      payments: [{ amount: 60, status: "DRAFT" }],
    });

    await service.applyToInvoice("cn-status-draft", "inv-status-draft", TEST_RECORDER);

    // capacity = 100 - 60(DRAFT) = 40, so applyAmount = 40. Buggy basis:
    // newPaid = alreadyPaid(60, DRAFT-inclusive) + 40 = 100 -> PAID. Fixed basis:
    // newPaid = sumConfirmed(0) + 40 = 40 -> PARTIAL.
    expect(prisma.invoicePayment.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ amount: 40 }) }),
    );
    expect(prisma.invoice.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: "PARTIAL" }) }),
    );
  });

  it("applyToInvoice: full exhaustion flips APPLIED + appliedToInvoiceId, invoice PAID", async () => {
    prisma.creditNote.findUnique.mockResolvedValue({
      id: "cn-p2",
      creditNoteNumber: "CN-2026-0011",
      amount: 50,
      amountUsed: 0,
      status: "ISSUED",
      customerId: "c1",
      expiresAt: null,
      appliedAt: null,
      appliedToInvoiceId: null,
      autoApplied: false,
    });
    prisma.invoice.findUnique.mockResolvedValue({
      id: "inv-p2",
      customerId: "c1",
      total: 50,
      dueDate: null,
      status: "SENT",
      payments: [],
    });

    await service.applyToInvoice("cn-p2", "inv-p2", TEST_RECORDER);

    expect(prisma.creditNote.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "cn-p2" },
        data: expect.objectContaining({
          amountUsed: 50,
          status: "APPLIED",
          appliedToInvoiceId: "inv-p2",
        }),
      }),
    );
    expect(prisma.invoice.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "inv-p2" },
        data: expect.objectContaining({ status: "PAID", paidAt: expect.any(Date) }),
      }),
    );
  });

  it("applyToInvoice: rejects an EXPIRED credit note before touching any money", async () => {
    prisma.creditNote.findUnique.mockResolvedValue({
      id: "cn-p3",
      creditNoteNumber: "CN-2026-0012",
      amount: 40,
      amountUsed: 0,
      status: "ISSUED",
      customerId: "c1",
      expiresAt: new Date(Date.now() - 60_000), // expired a minute ago
      appliedToInvoiceId: null,
    });

    await expect(service.applyToInvoice("cn-p3", "inv-p3", TEST_RECORDER)).rejects.toThrow(
      /expired/i,
    );
    expect(prisma.invoicePayment.create).not.toHaveBeenCalled();
    expect(prisma.creditNote.update).not.toHaveBeenCalled();
  });

  it("autoApplyOldestCreditsInTx: applies oldest-first, clamps the 2nd credit to the remaining invoice balance, stamps autoApplied", async () => {
    const older = {
      id: "cn-a",
      creditNoteNumber: "CN-2026-0020",
      amount: 50,
      amountUsed: 0,
      status: "ISSUED",
      customerId: "c1",
      expiresAt: null,
      appliedToInvoiceId: null,
      createdAt: new Date("2026-01-01"),
    };
    const newer = {
      id: "cn-b",
      creditNoteNumber: "CN-2026-0021",
      amount: 100,
      amountUsed: 0,
      status: "ISSUED",
      customerId: "c1",
      expiresAt: null,
      appliedToInvoiceId: null,
      createdAt: new Date("2026-02-01"),
    };
    prisma.creditNote.findMany.mockResolvedValue([older, newer]); // pre-sorted by the query

    prisma.invoice.findUnique
      .mockResolvedValueOnce({
        id: "inv-a1",
        total: 120,
        dueDate: null,
        status: "SENT",
        payments: [],
      })
      .mockResolvedValueOnce({
        id: "inv-a1",
        total: 120,
        dueDate: null,
        status: "PARTIAL",
        payments: [{ amount: 50, status: "PAID" }],
      })
      .mockResolvedValueOnce({
        id: "inv-a1",
        total: 120,
        dueDate: null,
        status: "PAID",
        payments: [
          { amount: 50, status: "PAID" },
          { amount: 70, status: "PAID" },
        ],
      });

    const result = await service.autoApplyOldestCreditsInTx(
      prisma as any,
      "inv-a1",
      "c1",
      TEST_RECORDER,
    );

    expect(prisma.creditNote.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ orderBy: { createdAt: "asc" } }),
    );
    expect(result).toEqual({ applied: 120, invoiceStatus: "PAID" });

    // 1st credit (older, $50) is fully consumed.
    expect(prisma.invoicePayment.create).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        data: expect.objectContaining({ creditNoteId: "cn-a", amount: 50 }),
      }),
    );
    // 2nd credit (newer, $100 of its own remaining) is clamped to the $70 left on the
    // invoice — the running-balance hard clamp, not the credit's own remaining.
    expect(prisma.invoicePayment.create).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        data: expect.objectContaining({ creditNoteId: "cn-b", amount: 70 }),
      }),
    );

    const cnAUpdate = prisma.creditNote.update.mock.calls.find(
      (c: any) => c[0].where.id === "cn-a",
    )![0];
    expect(cnAUpdate.data).toMatchObject({ status: "APPLIED", autoApplied: true, amountUsed: 50 });
    const cnBUpdate = prisma.creditNote.update.mock.calls.find(
      (c: any) => c[0].where.id === "cn-b",
    )![0];
    expect(cnBUpdate.data).toMatchObject({ status: "ISSUED", autoApplied: true, amountUsed: 70 });
  });

  it("autoApplyOldestCreditsInTx: skips an exhausted credit (JS remaining filter) and asserts the where.OR expiry predicate", async () => {
    const exhausted = {
      id: "cn-x",
      creditNoteNumber: "CN-2026-0030",
      amount: 30,
      amountUsed: 30, // remaining 0 — must NOT apply
      status: "ISSUED",
      customerId: "c1",
      expiresAt: null,
      appliedToInvoiceId: null,
      createdAt: new Date("2026-01-01"),
    };
    const open = {
      id: "cn-y",
      creditNoteNumber: "CN-2026-0031",
      amount: 50,
      amountUsed: 0,
      status: "ISSUED",
      customerId: "c1",
      expiresAt: null,
      appliedToInvoiceId: null,
      createdAt: new Date("2026-02-01"),
    };
    prisma.creditNote.findMany.mockResolvedValue([exhausted, open]);
    prisma.invoice.findUnique
      .mockResolvedValueOnce({
        id: "inv-a2",
        total: 50,
        dueDate: null,
        status: "SENT",
        payments: [],
      })
      .mockResolvedValueOnce({
        id: "inv-a2",
        total: 50,
        dueDate: null,
        status: "PAID",
        payments: [{ amount: 50, status: "PAID" }],
      });

    const result = await service.autoApplyOldestCreditsInTx(
      prisma as any,
      "inv-a2",
      "c1",
      TEST_RECORDER,
    );

    expect(prisma.creditNote.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          customerId: "c1",
          status: { not: "VOID" },
          OR: [{ expiresAt: null }, { expiresAt: { gt: expect.any(Date) } }],
        }),
      }),
    );
    expect(result).toEqual({ applied: 50, invoiceStatus: "PAID" });
    expect(prisma.invoicePayment.create).toHaveBeenCalledTimes(1);
    expect(prisma.invoicePayment.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ creditNoteId: "cn-y" }) }),
    );
    expect(prisma.creditNote.update).not.toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "cn-x" } }),
    );
  });

  it("autoApplyOldestCreditsInTx: a PAID invoice is idempotent on re-send — credits are never even fetched", async () => {
    prisma.invoice.findUnique.mockResolvedValueOnce({
      id: "inv-a3",
      total: 100,
      dueDate: null,
      status: "PAID",
      payments: [{ amount: 100, status: "PAID" }],
    });

    const result = await service.autoApplyOldestCreditsInTx(
      prisma as any,
      "inv-a3",
      "c1",
      TEST_RECORDER,
    );

    expect(result).toEqual({ applied: 0, invoiceStatus: null });
    expect(prisma.creditNote.findMany).not.toHaveBeenCalled();
    expect(prisma.invoicePayment.create).not.toHaveBeenCalled();
  });

  it("autoApplyOldestCreditsInTx: threads opts.excludeCreditNoteIds into the candidate query so an operator's explicit-amount order selection is not overridden by the sweep", async () => {
    prisma.invoice.findUnique.mockResolvedValueOnce({
      id: "inv-a4",
      total: 50,
      dueDate: null,
      status: "SENT",
      payments: [],
    });
    prisma.creditNote.findMany.mockResolvedValueOnce([]); // excluded id filtered server-side

    const result = await service.autoApplyOldestCreditsInTx(
      prisma as any,
      "inv-a4",
      "c1",
      TEST_RECORDER,
      {
        excludeCreditNoteIds: ["cn-explicit"],
      },
    );

    expect(prisma.creditNote.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: { notIn: ["cn-explicit"] } }),
      }),
    );
    expect(result).toEqual({ applied: 0, invoiceStatus: null });
  });

  it("autoApplyOldestCreditsInTx: an empty excludeCreditNoteIds does not add an id filter", async () => {
    prisma.invoice.findUnique.mockResolvedValueOnce({
      id: "inv-a5",
      total: 50,
      dueDate: null,
      status: "SENT",
      payments: [],
    });
    prisma.creditNote.findMany.mockResolvedValueOnce([]);

    await service.autoApplyOldestCreditsInTx(prisma as any, "inv-a5", "c1", TEST_RECORDER, {
      excludeCreditNoteIds: [],
    });

    const where = prisma.creditNote.findMany.mock.calls[0][0].where;
    expect(where.id).toBeUndefined();
  });
});

describe("CreditNotesService — order credit-note intents (unapply / settle / validate / update)", () => {
  let service: CreditNotesService;
  let prisma: ReturnType<typeof createMockPrisma>;

  beforeEach(async () => {
    prisma = createMockPrisma();
    const mod = await Test.createTestingModule({
      providers: [
        CreditNotesService,
        { provide: PrismaService, useValue: prisma },
        { provide: RouteFlowGateway, useValue: { emitCreditNoteCreated: jest.fn() } },
        {
          provide: RegulatedLedgerService,
          useValue: {
            reverseCreditNoteEntries: jest.fn().mockResolvedValue(undefined),
            unreverseCreditNoteEntries: jest.fn().mockResolvedValue(undefined),
            settleRegulatedLedger: jest.fn().mockResolvedValue({ written: 0, amendedPeriod: null }),
          },
        },
        {
          provide: CommissionEngineService,
          useValue: {
            syncInvoiceCommissionSafe: jest.fn().mockResolvedValue(undefined),
            syncOrderInvoices: jest.fn().mockResolvedValue(undefined),
            removeInvoiceCommission: jest.fn().mockResolvedValue(undefined),
          },
        },
        // Harness: CreditNotesService injects NumberingService (B267/B269);
        // these suites never exercise a mint, so the mock only satisfies DI.
        {
          provide: NumberingService,
          useValue: { reserveNext: jest.fn().mockResolvedValue("CN-2026-0001") },
        },
      ],
    }).compile();
    service = mod.get(CreditNotesService);
  });

  describe("releaseOrderCreditsInTx (cancel / delete unwind)", () => {
    it("restores every applied credit on the order and forgets the intents", async () => {
      prisma.invoicePayment.findMany.mockResolvedValueOnce([
        { id: "pay-a", invoiceId: "inv-1", creditNoteId: "cn-1", amount: 30, status: "PAID" },
        { id: "pay-b", invoiceId: "inv-2", creditNoteId: "cn-1", amount: 20, status: "PAID" },
      ]);
      // restoreCreditFromPaymentInTx reads the note then the invoice, per payment;
      // releaseCreditsInTx separately looks up the creditNoteNumber (once per note,
      // memoized after the first payment) via the converted findFirst.
      prisma.creditNote.findUnique
        .mockResolvedValueOnce({
          id: "cn-1",
          amount: 100,
          amountUsed: 50,
          status: "ISSUED",
          appliedToInvoiceId: null,
        })
        .mockResolvedValueOnce({
          id: "cn-1",
          amount: 100,
          amountUsed: 20,
          status: "ISSUED",
          appliedToInvoiceId: null,
        });
      prisma.creditNote.findFirst.mockResolvedValueOnce({ creditNoteNumber: "CN-1" });
      prisma.invoice.findUnique
        .mockResolvedValueOnce({
          id: "inv-1",
          total: 30,
          dueDate: null,
          status: "PAID",
          payments: [],
        })
        .mockResolvedValueOnce({
          id: "inv-2",
          total: 20,
          dueDate: null,
          status: "PAID",
          payments: [],
        });

      const released = await service.releaseOrderCreditsInTx(prisma as any, "order-1");

      expect(prisma.invoicePayment.delete).toHaveBeenCalledWith({ where: { id: "pay-a" } });
      expect(prisma.invoicePayment.delete).toHaveBeenCalledWith({ where: { id: "pay-b" } });
      // Both applications roll up under the one note that made them.
      expect(released).toEqual([{ creditNoteId: "cn-1", creditNoteNumber: "CN-1", amount: 50 }]);
      // Intents must go, or the next settle re-applies what we just gave back.
      expect(prisma.orderCreditNote.deleteMany).toHaveBeenCalledWith({
        where: { orderId: "order-1" },
      });
    });

    it("sweeps credits off invoices that are ALREADY void — the stranded-money case", async () => {
      // settleOrderCreditsInTx filters VOID invoices out, so before this existed a
      // credit applied to a since-voided invoice could never be recovered.
      prisma.invoicePayment.findMany.mockResolvedValueOnce([
        { id: "pay-v", invoiceId: "inv-void", creditNoteId: "cn-9", amount: 25, status: "PAID" },
      ]);
      prisma.creditNote.findUnique.mockResolvedValueOnce({
        id: "cn-9",
        amount: 25,
        amountUsed: 25,
        status: "APPLIED",
        appliedToInvoiceId: "inv-void",
      });
      prisma.creditNote.findFirst.mockResolvedValueOnce({ creditNoteNumber: "CN-9" });
      prisma.invoice.findUnique.mockResolvedValueOnce({
        id: "inv-void",
        total: 25,
        dueDate: null,
        status: "VOID",
        payments: [],
      });

      const released = await service.releaseOrderCreditsInTx(prisma as any, "order-9");

      // The query must NOT constrain invoice status — that filter is the bug.
      const where = prisma.invoicePayment.findMany.mock.calls[0][0].where;
      expect(where.invoice).toEqual({ orderId: "order-9" });
      expect(released[0]).toMatchObject({ creditNoteId: "cn-9", amount: 25 });
      expect(prisma.creditNote.update.mock.calls[0][0].data).toMatchObject({
        amountUsed: 0,
        status: "ISSUED",
      });
    });

    it("revives a note that expired while its money sat on the invoice", async () => {
      prisma.invoicePayment.findMany.mockResolvedValueOnce([
        { id: "pay-x", invoiceId: "inv-x", creditNoteId: "cn-x", amount: 15, status: "PAID" },
      ]);
      prisma.creditNote.findUnique.mockResolvedValueOnce({
        id: "cn-x",
        amount: 15,
        amountUsed: 15,
        status: "APPLIED",
        appliedToInvoiceId: "inv-x",
        expiresAt: new Date("2020-01-01"), // long past
      });
      prisma.creditNote.findFirst.mockResolvedValueOnce({ creditNoteNumber: "CN-X" });
      prisma.invoice.findUnique.mockResolvedValueOnce({
        id: "inv-x",
        total: 15,
        dueDate: null,
        status: "PAID",
        payments: [],
      });

      await service.releaseOrderCreditsInTx(prisma as any, "order-x");

      // Money handed back to an expired note would be invisible to every "open
      // credit" reader — clearing the stale expiry keeps it spendable.
      expect(prisma.creditNote.update.mock.calls[0][0].data).toMatchObject({
        amountUsed: 0,
        status: "ISSUED",
        expiresAt: null,
      });
    });

    it("leaves a FUTURE expiry alone — that note is still validly dated", async () => {
      const future = new Date(Date.now() + 90 * 24 * 3600 * 1000);
      prisma.invoicePayment.findMany.mockResolvedValueOnce([
        { id: "pay-f", invoiceId: "inv-f", creditNoteId: "cn-f", amount: 10, status: "PAID" },
      ]);
      prisma.creditNote.findUnique.mockResolvedValueOnce({
        id: "cn-f",
        amount: 10,
        amountUsed: 10,
        status: "APPLIED",
        appliedToInvoiceId: "inv-f",
        expiresAt: future,
      });
      prisma.creditNote.findFirst.mockResolvedValueOnce({ creditNoteNumber: "CN-F" });
      prisma.invoice.findUnique.mockResolvedValueOnce({
        id: "inv-f",
        total: 10,
        dueDate: null,
        status: "PAID",
        payments: [],
      });

      await service.releaseOrderCreditsInTx(prisma as any, "order-f");

      expect(prisma.creditNote.update.mock.calls[0][0].data.expiresAt).toBeUndefined();
    });

    it("is a no-op when the order never had a credit applied", async () => {
      prisma.invoicePayment.findMany.mockResolvedValueOnce([]);

      const released = await service.releaseOrderCreditsInTx(prisma as any, "order-none");

      expect(released).toEqual([]);
      expect(prisma.creditNote.update).not.toHaveBeenCalled();
    });
  });

  describe("previewOrderCreditRelease", () => {
    it("totals per note WITHOUT moving any money", async () => {
      prisma.invoicePayment.findMany.mockResolvedValueOnce([
        {
          id: "p1",
          creditNoteId: "cn-1",
          amount: 30,
          status: "PAID",
          creditNote: { creditNoteNumber: "CN-1" },
        },
        {
          id: "p2",
          creditNoteId: "cn-1",
          amount: 20,
          status: "PAID",
          creditNote: { creditNoteNumber: "CN-1" },
        },
        {
          id: "p3",
          creditNoteId: "cn-2",
          amount: 5,
          status: "PAID",
          creditNote: { creditNoteNumber: "CN-2" },
        },
      ]);

      const preview = await service.previewOrderCreditRelease("order-1");

      expect(preview).toEqual([
        { creditNoteId: "cn-1", creditNoteNumber: "CN-1", amount: 50 },
        { creditNoteId: "cn-2", creditNoteNumber: "CN-2", amount: 5 },
      ]);
      expect(prisma.invoicePayment.delete).not.toHaveBeenCalled();
      expect(prisma.creditNote.update).not.toHaveBeenCalled();
    });
  });

  describe("unapplyFromInvoice", () => {
    it("restores amountUsed, flips APPLIED→ISSUED, and clears appliedToInvoiceId", async () => {
      prisma.invoicePayment.findMany.mockResolvedValueOnce([
        {
          id: "pay-1",
          invoiceId: "inv-1",
          creditNoteId: "cn-1",
          amount: 40,
          status: "PAID",
          createdAt: new Date("2026-01-02"),
        },
      ]);
      // 1st creditNote.findUnique: inside restoreCreditFromPaymentInTx (fetch to update).
      // 2nd: the final fresh-row read at the end of unapplyFromInvoice.
      prisma.creditNote.findUnique
        .mockResolvedValueOnce({
          id: "cn-1",
          amount: 40,
          amountUsed: 40,
          status: "APPLIED",
          appliedToInvoiceId: "inv-1",
        })
        .mockResolvedValueOnce({ id: "cn-1", amount: 40, amountUsed: 0, status: "ISSUED" });
      // invoice.findUnique: inside restoreCreditFromPaymentInTx (recompute status).
      // invoice.findFirst: unapplyFromInvoice's own orderId lookup (converted read).
      prisma.invoice.findUnique.mockResolvedValueOnce({
        id: "inv-1",
        total: 100,
        dueDate: null,
        status: "PAID",
        payments: [],
      });
      prisma.invoice.findFirst.mockResolvedValueOnce({ orderId: null });

      const result = await service.unapplyFromInvoice("cn-1", "inv-1");

      expect(prisma.invoicePayment.delete).toHaveBeenCalledWith({ where: { id: "pay-1" } });
      const cnUpdate = prisma.creditNote.update.mock.calls[0][0];
      expect(cnUpdate.data).toMatchObject({
        amountUsed: 0,
        status: "ISSUED",
        appliedToInvoiceId: null,
      });
      expect(result).toMatchObject({ id: "cn-1", amountUsed: 0, status: "ISSUED" });
    });

    it("on a credit partially consumed by ANOTHER invoice, restores only this pair's dollars", async () => {
      prisma.invoicePayment.findMany.mockResolvedValueOnce([
        {
          id: "pay-2",
          invoiceId: "inv-2",
          creditNoteId: "cn-2",
          amount: 40,
          status: "PAID",
          createdAt: new Date("2026-01-05"),
        },
      ]);
      // amountUsed=70 reflects $40 on THIS invoice + $30 already consumed elsewhere.
      prisma.creditNote.findUnique
        .mockResolvedValueOnce({
          id: "cn-2",
          amount: 100,
          amountUsed: 70,
          status: "ISSUED",
          appliedToInvoiceId: null,
        })
        .mockResolvedValueOnce({ id: "cn-2", amount: 100, amountUsed: 30, status: "ISSUED" });
      prisma.invoice.findUnique.mockResolvedValueOnce({
        id: "inv-2",
        total: 50,
        dueDate: null,
        status: "PARTIAL",
        payments: [],
      });
      prisma.invoice.findFirst.mockResolvedValueOnce({ orderId: null });

      await service.unapplyFromInvoice("cn-2", "inv-2");

      const cnUpdate = prisma.creditNote.update.mock.calls[0][0];
      // 70 - 40 = 30: the OTHER invoice's $30 consumption is untouched.
      expect(cnUpdate.data.amountUsed).toBe(30);
      expect(cnUpdate.data.status).toBe("ISSUED");
    });

    it("throws when there is no active application of this credit to this invoice", async () => {
      prisma.invoicePayment.findMany.mockResolvedValueOnce([]);
      await expect(service.unapplyFromInvoice("cn-3", "inv-3")).rejects.toThrow(
        /no active application/i,
      );
      expect(prisma.creditNote.update).not.toHaveBeenCalled();
    });

    it("reduces the order intent so a later settle doesn't just re-apply the restored dollars", async () => {
      prisma.invoicePayment.findMany.mockResolvedValueOnce([
        {
          id: "pay-4",
          invoiceId: "inv-4",
          creditNoteId: "cn-4",
          amount: 25,
          status: "PAID",
          createdAt: new Date("2026-01-06"),
        },
      ]);
      prisma.creditNote.findUnique
        .mockResolvedValueOnce({
          id: "cn-4",
          amount: 100,
          amountUsed: 25,
          status: "ISSUED",
          appliedToInvoiceId: null,
        })
        .mockResolvedValueOnce({ id: "cn-4", amount: 100, amountUsed: 0, status: "ISSUED" });
      prisma.invoice.findUnique.mockResolvedValueOnce({
        id: "inv-4",
        total: 25,
        dueDate: null,
        status: "SENT",
        payments: [],
      });
      prisma.invoice.findFirst.mockResolvedValueOnce({ orderId: "order-4" });
      prisma.orderCreditNote.findFirst.mockResolvedValueOnce({
        id: "ocn-4",
        orderId: "order-4",
        creditNoteId: "cn-4",
        amount: 25, // explicit $25 request, fully restored — should be removed
      });

      await service.unapplyFromInvoice("cn-4", "inv-4");

      expect(prisma.orderCreditNote.delete).toHaveBeenCalledWith({ where: { id: "ocn-4" } });
    });
  });

  describe("settleOrderCreditsInTx", () => {
    it("applies a stored (null-amount) intent once an invoice exists; a second call is idempotent (applies 0)", async () => {
      const baseIntent = {
        id: "ocn-1",
        orderId: "order-1",
        creditNoteId: "cn-3",
        amount: null,
        createdAt: new Date("2026-01-01"),
      };
      prisma.orderCreditNote.findMany.mockResolvedValueOnce([
        {
          ...baseIntent,
          creditNote: { id: "cn-3", amount: 50, amountUsed: 0, status: "ISSUED", expiresAt: null },
        },
      ]);
      prisma.invoice.findMany.mockResolvedValueOnce([
        {
          id: "inv-3",
          invoiceNumber: "INV-0001",
          total: 100,
          dueDate: null,
          status: "SENT",
          payments: [],
        },
      ]);
      prisma.creditNote.findUnique.mockResolvedValueOnce({
        id: "cn-3",
        amount: 50,
        amountUsed: 0,
        status: "ISSUED",
        appliedToInvoiceId: null,
        appliedAt: null,
        autoApplied: false,
      });
      prisma.invoice.findUnique.mockResolvedValueOnce({
        id: "inv-3",
        total: 100,
        dueDate: null,
        status: "SENT",
        payments: [],
      });

      const first = await service.settleOrderCreditsInTx(prisma as any, "order-1", TEST_RECORDER);
      expect(first).toEqual({ applied: 50, unapplied: 0 });

      // Re-mock as if the first apply had actually persisted: the invoice now carries
      // the $50 CREDIT_NOTE payment and the credit is fully consumed — a re-run
      // must be a no-op (idempotent).
      prisma.orderCreditNote.findMany.mockResolvedValueOnce([
        {
          ...baseIntent,
          creditNote: {
            id: "cn-3",
            amount: 50,
            amountUsed: 50,
            status: "APPLIED",
            expiresAt: null,
          },
        },
      ]);
      prisma.invoice.findMany.mockResolvedValueOnce([
        {
          id: "inv-3",
          invoiceNumber: "INV-0001",
          total: 100,
          dueDate: null,
          status: "PARTIAL",
          payments: [
            {
              id: "pay-3",
              amount: 50,
              status: "PAID",
              method: "CREDIT_NOTE",
              creditNoteId: "cn-3",
              createdAt: new Date(),
            },
          ],
        },
      ]);

      const second = await service.settleOrderCreditsInTx(prisma as any, "order-1", TEST_RECORDER);
      expect(second).toEqual({ applied: 0, unapplied: 0 });
    });

    it("shrink pass: an invoice total dropped below Σ payments reduces the credit payment and decrements amountUsed; cash is untouched", async () => {
      prisma.orderCreditNote.findMany.mockResolvedValueOnce([]); // no apply-phase intents needed
      prisma.invoice.findMany.mockResolvedValueOnce([
        {
          id: "inv-4",
          invoiceNumber: "INV-0002",
          total: 60, // shrunk from 100
          dueDate: null,
          status: "PARTIAL",
          payments: [
            {
              id: "pay-cash",
              amount: 40,
              status: "PAID",
              method: "CASH",
              creditNoteId: null,
              createdAt: new Date("2026-01-01"),
            },
            {
              id: "pay-credit",
              amount: 60,
              status: "PAID",
              method: "CREDIT_NOTE",
              creditNoteId: "cn-4",
              createdAt: new Date("2026-01-02"),
            },
          ],
        },
      ]);
      prisma.creditNote.findUnique.mockResolvedValueOnce({
        id: "cn-4",
        amount: 100,
        amountUsed: 60,
        status: "ISSUED",
        appliedToInvoiceId: null,
      });
      prisma.invoice.findUnique.mockResolvedValueOnce({
        id: "inv-4",
        total: 60,
        dueDate: null,
        status: "PARTIAL",
        payments: [
          { amount: 40, status: "PAID" },
          { amount: 20, status: "PAID" },
        ],
      });

      const result = await service.settleOrderCreditsInTx(prisma as any, "order-4", TEST_RECORDER);

      expect(result.unapplied).toBe(40);
      expect(prisma.invoicePayment.update).toHaveBeenCalledWith({
        where: { id: "pay-credit" },
        data: { amount: 20 },
      });
      expect(prisma.invoicePayment.update).not.toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: "pay-cash" } }),
      );
      expect(prisma.invoicePayment.delete).not.toHaveBeenCalled();
      const cnUpdate = prisma.creditNote.update.mock.calls[0][0];
      expect(cnUpdate.data.amountUsed).toBe(20);
    });

    // PR-2 review (routeflow-Lead, 2026-09-16) REG-B1-shrink: a DRAFT sibling payment
    // (e.g. an unconfirmed bank-reconciliation import) must still be counted in the
    // shrink pass's "excess paid" figure. With the earlier (reverted) sumConfirmed
    // basis, $40 PAID credit + $60 DRAFT on an invoice shrunk to $70 reported excess =
    // 40 - 70 (negative) and refunded nothing, silently leaving the real $30
    // over-collection (100 not-void dollars against a $70 total) stuck on the invoice.
    it("REG-B1-shrink: a DRAFT sibling still counts toward excess — 40 PAID credit + 60 DRAFT on a $70 invoice refunds the real $30 excess", async () => {
      prisma.orderCreditNote.findMany.mockResolvedValueOnce([]);
      prisma.invoice.findMany.mockResolvedValueOnce([
        {
          id: "inv-shrink-draft",
          invoiceNumber: "INV-SHRINK-DRAFT",
          total: 70, // shrunk from 100
          dueDate: null,
          status: "PARTIAL",
          payments: [
            {
              id: "pay-draft-cash",
              amount: 60,
              status: "DRAFT",
              method: "CASH",
              creditNoteId: null,
              createdAt: new Date("2026-01-01"),
            },
            {
              id: "pay-credit-shrink",
              amount: 40,
              status: "PAID",
              method: "CREDIT_NOTE",
              creditNoteId: "cn-shrink",
              createdAt: new Date("2026-01-02"),
            },
          ],
        },
      ]);
      prisma.creditNote.findUnique.mockResolvedValueOnce({
        id: "cn-shrink",
        amount: 100,
        amountUsed: 40,
        status: "ISSUED",
        appliedToInvoiceId: null,
      });
      prisma.invoice.findUnique.mockResolvedValueOnce({
        id: "inv-shrink-draft",
        total: 70,
        dueDate: null,
        status: "PARTIAL",
        payments: [
          { amount: 60, status: "DRAFT" },
          { amount: 10, status: "PAID" },
        ],
      });

      const result = await service.settleOrderCreditsInTx(
        prisma as any,
        "order-shrink-draft",
        TEST_RECORDER,
      );

      // excess = (60 DRAFT + 40 PAID) - 70 = 30 — NOT 40 - 70 (negative).
      expect(result.unapplied).toBe(30);
      expect(prisma.invoicePayment.update).toHaveBeenCalledWith({
        where: { id: "pay-credit-shrink" },
        data: { amount: 10 },
      });
      const cnUpdate = prisma.creditNote.update.mock.calls[0][0];
      expect(cnUpdate.data.amountUsed).toBe(10);
    });

    // B315: the shrink pass only ever looked at CREDIT_NOTE payments — an applied ADVANCE
    // (wallet money exactly like a credit note) just stayed "spent" against a total that no
    // longer existed once the order edit shrunk the invoice, silently losing the customer's
    // prepaid dollars instead of giving them back to AdvancePayment.balance.
    it("REG-B315 shrink pass: an invoice total dropped below an applied ADVANCE restores the excess to the wallet's AdvancePayment.balance", async () => {
      prisma.orderCreditNote.findMany.mockResolvedValueOnce([]); // no apply-phase intents needed
      prisma.invoice.findMany.mockResolvedValueOnce([
        {
          id: "inv-adv",
          invoiceNumber: "INV-ADV",
          total: 60, // shrunk from 100
          dueDate: null,
          status: "PARTIAL",
          payments: [
            {
              id: "pay-advance",
              amount: 100,
              status: "PAID",
              method: "ADVANCE",
              advancePaymentId: "ap-1",
              creditNoteId: null,
              createdAt: new Date("2026-01-02"),
            },
          ],
        },
      ]);
      prisma.invoice.findUnique.mockResolvedValueOnce({
        id: "inv-adv",
        total: 60,
        dueDate: null,
        status: "PARTIAL",
        payments: [{ amount: 60, status: "PAID" }],
      });

      (prisma.$executeRaw as jest.Mock).mockImplementation(async () => 1); // W-1556: the capped restore matched
      const result = await service.settleOrderCreditsInTx(
        prisma as any,
        "order-adv",
        TEST_RECORDER,
      );

      // $40 excess (100 paid - 60 total) comes back to the wallet.
      expect(result.unapplied).toBe(40);
      expect(prisma.invoicePayment.update).toHaveBeenCalledWith({
        where: { id: "pay-advance" },
        data: { amount: 60 },
      });
      expect(prisma.invoicePayment.delete).not.toHaveBeenCalled();
      // Opus review (F39): the balance restore is ONE atomic `LEAST(amount, balance + $restore)`
      // UPDATE — never a findUnique-then-update read-modify-write, which would reopen B310's
      // lost-update class on this same column. No `advancePayment.findUnique`/`.update` mock is
      // even set up above; if the code regressed to the read-then-write shape, those calls
      // would return the mock's untouched defaults (null / {}) and this assertion would fail.
      const rawCall = prisma.$executeRaw.mock.calls.find((args: any) =>
        args[0].join("?").includes("AdvancePayment"),
      );
      expect(rawCall).toBeDefined();
      const [strings, restoreArg, idArg] = rawCall!;
      expect(strings.join("?")).toContain("LEAST(amount, balance +");
      expect(restoreArg).toBe(40);
      expect(idArg).toBe("ap-1");
      expect(prisma.advancePayment.update).not.toHaveBeenCalled();
    });

    // B406: the raw AdvancePayment UPDATE (Opus review F39's atomic LEAST(), above) had no
    // tenantId predicate — a latent hazard, not a live cross-tenant write (payment.advancePaymentId
    // only ever reaches it via a tenant-scoped tx.invoice.findMany read), but worth closing as
    // defense-in-depth for a future caller that feeds this an unscoped id. Pins that the query
    // text and the bound tenantId are both actually present, not just that a string appears
    // somewhere in the SQL.
    it("REG-B406 the AdvancePayment balance-restore UPDATE scopes by tenantId, not id alone", async () => {
      prisma.orderCreditNote.findMany.mockResolvedValueOnce([]);
      prisma.invoice.findMany.mockResolvedValueOnce([
        {
          id: "inv-adv-2",
          invoiceNumber: "INV-ADV-2",
          total: 60,
          dueDate: null,
          status: "PARTIAL",
          payments: [
            {
              id: "pay-advance-2",
              amount: 100,
              status: "PAID",
              method: "ADVANCE",
              advancePaymentId: "ap-2",
              creditNoteId: null,
              createdAt: new Date("2026-01-02"),
            },
          ],
        },
      ]);
      prisma.invoice.findUnique.mockResolvedValueOnce({
        id: "inv-adv-2",
        total: 60,
        dueDate: null,
        status: "PARTIAL",
        payments: [{ amount: 60, status: "PAID" }],
      });

      (prisma.$executeRaw as jest.Mock).mockImplementation(async () => 1); // W-1556: the capped restore matched
      await service.settleOrderCreditsInTx(prisma as any, "order-adv-2", TEST_RECORDER);

      const rawCall = prisma.$executeRaw.mock.calls.find((args: any) =>
        args[0].join("?").includes("AdvancePayment"),
      );
      expect(rawCall).toBeDefined();
      const [strings, , idArg, tenantIdArg] = rawCall!;
      expect(strings.join("?")).toContain('AND "tenantId" = ');
      expect(idArg).toBe("ap-2");
      // The mock prisma's getTenantId() default ("test-tenant") is what settleOrderCreditsInTx
      // resolves and threads through when the caller passes none explicitly.
      expect(tenantIdArg).toBe("test-tenant");
    });

    // W-1556 (SA-1552): the capped restore is still a write onto the advance, so a reversed (`:REVERSED`) advance must
    // take nothing back. The one conditional write (advance-balance-write.ts) carries the not-reversed predicate; when
    // it matches no row the shrink pass throws a coded 409 and the order-edit tx rolls back instead of carrying on.
    it("REG-W1556 shrink pass: an applied ADVANCE on a reversed advance refuses (409 ADVANCE_REVERSED)", async () => {
      prisma.orderCreditNote.findMany.mockResolvedValueOnce([]);
      prisma.invoice.findMany.mockResolvedValueOnce([
        {
          id: "inv-adv-rev",
          invoiceNumber: "INV-ADV-REV",
          total: 60,
          dueDate: null,
          status: "PARTIAL",
          payments: [
            {
              id: "pay-advance-rev",
              amount: 100,
              status: "PAID",
              method: "ADVANCE",
              advancePaymentId: "ap-rev",
              creditNoteId: null,
              createdAt: new Date("2026-01-02"),
            },
          ],
        },
      ]);
      prisma.invoice.findUnique.mockResolvedValueOnce({
        id: "inv-adv-rev",
        total: 60,
        dueDate: null,
        status: "PARTIAL",
        payments: [{ amount: 60, status: "PAID" }],
      });
      // The capped restore matches no row: the advance is :REVERSED.
      (prisma.$executeRaw as jest.Mock).mockImplementation(async (strings: TemplateStringsArray) =>
        strings.join("?").includes('"AdvancePayment"') ? 0 : 1,
      );

      const err = await service
        .settleOrderCreditsInTx(prisma as any, "order-adv-rev", TEST_RECORDER)
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ConflictException);
      expect((err as ConflictException).getResponse()).toMatchObject({
        code: CODES.ADVANCE_REVERSED,
      });
      const rawCall = (prisma.$executeRaw as jest.Mock).mock.calls.find((args: any) =>
        args[0].join("?").includes("AdvancePayment"),
      );
      expect(rawCall![0].join("?")).toContain("NOT LIKE");
      expect(rawCall![rawCall!.length - 1]).toBe("%:REVERSED");
    });

    it("explicit-amount intent applies exactly min(requested amount, credit remaining, invoice balance)", async () => {
      prisma.orderCreditNote.findMany.mockResolvedValueOnce([
        {
          id: "ocn-2",
          orderId: "order-5",
          creditNoteId: "cn-5",
          amount: 30, // operator requested $30
          createdAt: new Date("2026-01-01"),
          creditNote: {
            id: "cn-5",
            amount: 100,
            amountUsed: 80,
            status: "ISSUED",
            expiresAt: null,
          }, // $20 remaining
        },
      ]);
      prisma.invoice.findMany.mockResolvedValueOnce([
        {
          id: "inv-5",
          invoiceNumber: "INV-0003",
          total: 50,
          dueDate: null,
          status: "SENT",
          payments: [],
        },
      ]);
      prisma.creditNote.findUnique.mockResolvedValueOnce({
        id: "cn-5",
        amount: 100,
        amountUsed: 80,
        status: "ISSUED",
        appliedToInvoiceId: null,
        appliedAt: null,
        autoApplied: false,
      });
      prisma.invoice.findUnique.mockResolvedValueOnce({
        id: "inv-5",
        total: 50,
        dueDate: null,
        status: "SENT",
        payments: [],
      });

      const result = await service.settleOrderCreditsInTx(prisma as any, "order-5", TEST_RECORDER);

      expect(result.applied).toBe(20); // min(30 requested, 20 remaining, 50 balance)
      expect(prisma.invoicePayment.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ amount: 20, creditNoteId: "cn-5" }),
        }),
      );
    });

    it("is a no-op when the order has no non-VOID invoices yet", async () => {
      prisma.orderCreditNote.findMany.mockResolvedValueOnce([
        {
          id: "ocn-9",
          orderId: "order-9",
          creditNoteId: "cn-9",
          amount: null,
          createdAt: new Date(),
        },
      ]);
      prisma.invoice.findMany.mockResolvedValueOnce([]);

      const result = await service.settleOrderCreditsInTx(prisma as any, "order-9", TEST_RECORDER);

      expect(result).toEqual({ applied: 0, unapplied: 0 });
      expect(prisma.invoicePayment.create).not.toHaveBeenCalled();
    });
  });

  describe("validateSelectionsForCustomer", () => {
    // B1204: every refusal carries CREDIT_NOTE_UNAVAILABLE so the web shows its fixed copy by CODE.
    const UNAVAILABLE = { response: { code: "CREDIT_NOTE_UNAVAILABLE" } };
    it("rejects a duplicate creditNoteId in the selection list", async () => {
      await expect(
        service.validateSelectionsForCustomer(prisma as any, "c1", [
          { creditNoteId: "cn-1" },
          { creditNoteId: "cn-1" },
        ]),
      ).rejects.toMatchObject(UNAVAILABLE);
    });

    it("rejects an unknown credit note id", async () => {
      prisma.creditNote.findMany.mockResolvedValueOnce([]);
      await expect(
        service.validateSelectionsForCustomer(prisma as any, "c1", [
          { creditNoteId: "cn-missing" },
        ]),
      ).rejects.toMatchObject(UNAVAILABLE);
    });

    it("rejects a credit note belonging to a different customer", async () => {
      prisma.creditNote.findMany.mockResolvedValueOnce([
        { id: "cn-1", customerId: "other-customer", status: "ISSUED", expiresAt: null },
      ]);
      await expect(
        service.validateSelectionsForCustomer(prisma as any, "c1", [{ creditNoteId: "cn-1" }]),
      ).rejects.toMatchObject(UNAVAILABLE);
    });

    it("rejects a VOID credit note", async () => {
      prisma.creditNote.findMany.mockResolvedValueOnce([
        { id: "cn-1", customerId: "c1", status: "VOID", expiresAt: null },
      ]);
      await expect(
        service.validateSelectionsForCustomer(prisma as any, "c1", [{ creditNoteId: "cn-1" }]),
      ).rejects.toMatchObject(UNAVAILABLE);
    });

    it("rejects an expired credit note", async () => {
      prisma.creditNote.findMany.mockResolvedValueOnce([
        {
          id: "cn-1",
          customerId: "c1",
          status: "ISSUED",
          expiresAt: new Date(Date.now() - 60_000),
        },
      ]);
      await expect(
        service.validateSelectionsForCustomer(prisma as any, "c1", [{ creditNoteId: "cn-1" }]),
      ).rejects.toMatchObject(UNAVAILABLE);
    });

    it("ACCEPTS a fully-consumed selection (idempotent resubmit) — no remaining-balance check", async () => {
      prisma.creditNote.findMany.mockResolvedValueOnce([
        {
          id: "cn-1",
          customerId: "c1",
          status: "APPLIED",
          amount: 50,
          amountUsed: 50,
          expiresAt: null,
        },
      ]);
      await expect(
        service.validateSelectionsForCustomer(prisma as any, "c1", [
          { creditNoteId: "cn-1", amount: 50 },
        ]),
      ).resolves.toBeUndefined();
    });

    it("is a no-op for an empty selection list (no query issued)", async () => {
      await service.validateSelectionsForCustomer(prisma as any, "c1", []);
      expect(prisma.creditNote.findMany).not.toHaveBeenCalled();
    });
  });

  describe("syncOrderCreditSelections", () => {
    it("undefined selections leaves credits untouched (no reads or writes)", async () => {
      await service.syncOrderCreditSelections(prisma as any, "order-1", "c1", undefined);
      expect(prisma.orderCreditNote.findMany).not.toHaveBeenCalled();
    });

    it("creates a new OrderCreditNote row for a newly selected credit not previously stored", async () => {
      prisma.creditNote.findMany.mockResolvedValueOnce([
        { id: "cn-1", customerId: "c1", status: "ISSUED", expiresAt: null },
      ]);
      prisma.orderCreditNote.findMany.mockResolvedValueOnce([]); // nothing stored yet

      await service.syncOrderCreditSelections(prisma as any, "order-1", "c1", [
        { creditNoteId: "cn-1", amount: 20 },
      ]);

      expect(prisma.orderCreditNote.create).toHaveBeenCalledWith({
        data: { orderId: "order-1", creditNoteId: "cn-1", amount: 20, tenantId: "test-tenant" },
      });
    });

    it("drops a de-selected credit: pulls back its money then deletes the row", async () => {
      prisma.orderCreditNote.findMany.mockResolvedValueOnce([
        { id: "ocn-1", orderId: "order-1", creditNoteId: "cn-1", amount: null },
      ]);
      prisma.invoicePayment.findMany.mockResolvedValueOnce([
        {
          id: "pay-1",
          invoiceId: "inv-1",
          creditNoteId: "cn-1",
          amount: 15,
          status: "PAID",
          createdAt: new Date(),
        },
      ]);
      prisma.creditNote.findUnique.mockResolvedValueOnce({
        id: "cn-1",
        amount: 15,
        amountUsed: 15,
        status: "APPLIED",
        appliedToInvoiceId: "inv-1",
      });
      prisma.invoice.findUnique.mockResolvedValueOnce({
        id: "inv-1",
        total: 15,
        dueDate: null,
        status: "PAID",
        payments: [],
      });

      // Selection list is now empty — cn-1 was de-selected.
      await service.syncOrderCreditSelections(prisma as any, "order-1", "c1", []);

      expect(prisma.invoicePayment.delete).toHaveBeenCalledWith({ where: { id: "pay-1" } });
      expect(prisma.orderCreditNote.delete).toHaveBeenCalledWith({ where: { id: "ocn-1" } });
      expect(prisma.orderCreditNote.create).not.toHaveBeenCalled();
    });
  });

  describe("updateCreditNote", () => {
    it("edits the reason at ANY status (e.g. APPLIED)", async () => {
      prisma.creditNote.findFirst.mockResolvedValueOnce({ id: "cn-1", status: "APPLIED" });
      prisma.creditNote.update.mockResolvedValueOnce({ id: "cn-1", reason: "updated reason" });

      const result = await service.updateCreditNote("cn-1", { reason: "updated reason" });

      expect(prisma.creditNote.update).toHaveBeenCalledWith({
        where: { id: "cn-1" },
        data: { reason: "updated reason" },
      });
      expect(result).toMatchObject({ reason: "updated reason" });
    });

    it("rejects an expiresAt edit when the credit note is not ISSUED", async () => {
      prisma.creditNote.findFirst.mockResolvedValueOnce({ id: "cn-1", status: "APPLIED" });
      await expect(service.updateCreditNote("cn-1", { expiresAt: "2030-01-01" })).rejects.toThrow(
        /ISSUED/,
      );
      expect(prisma.creditNote.update).not.toHaveBeenCalled();
    });

    it("allows an expiresAt edit while ISSUED", async () => {
      prisma.creditNote.findFirst.mockResolvedValueOnce({ id: "cn-1", status: "ISSUED" });
      await service.updateCreditNote("cn-1", { expiresAt: "2030-01-01" });
      expect(prisma.creditNote.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: "cn-1" },
          data: expect.objectContaining({ expiresAt: expect.any(Date) }),
        }),
      );
    });

    // #2648 / SA-535(a): the in-place edit never touches a VOID note, refuses a past expiry, and
    // leaves an EDITED audit row with what changed.
    it("a VOID note is not editable (409), nothing written", async () => {
      prisma.creditNote.findFirst.mockResolvedValueOnce({ id: "cn-1", status: "VOID" });
      await expect(service.updateCreditNote("cn-1", { reason: "x" })).rejects.toThrow(
        ConflictException,
      );
      expect(prisma.creditNote.update).not.toHaveBeenCalled();
    });

    it("a past expiresAt is a 400", async () => {
      prisma.creditNote.findFirst.mockResolvedValueOnce({ id: "cn-1", status: "ISSUED" });
      await expect(
        service.updateCreditNote("cn-1", { expiresAt: "2020-01-01T00:00:00.000Z" }),
      ).rejects.toThrow(/in the future/);
      expect(prisma.creditNote.update).not.toHaveBeenCalled();
    });

    it("writes an EDITED audit row with the fields that changed", async () => {
      prisma.creditNote.findFirst.mockResolvedValueOnce({
        id: "cn-1",
        status: "ISSUED",
        reason: "old",
        expiresAt: null,
      });
      prisma.creditNote.update.mockResolvedValueOnce({ id: "cn-1", reason: "new" });
      await service.updateCreditNote("cn-1", { reason: "new" }, "user-1");
      expect(prisma.auditLog.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          action: "EDITED",
          entityType: "CreditNote",
          entityId: "cn-1",
          userId: "user-1",
          // W-1504 PR-3c: the v1 envelope; before/after are only the fields that changed.
          meta: expect.objectContaining({
            v: 1,
            before: { reason: "old" },
            after: { reason: "new" },
            reason: null,
            refs: [],
          }),
        }),
      });
    });

    // SA-535b: a save that changes nothing writes nothing — no update, no EDITED row.
    it("a no-op save (same reason, same expiry, or an empty body) writes nothing", async () => {
      const exp = new Date("2031-05-01T00:00:00.000Z");
      const note = { id: "cn-1", status: "ISSUED", reason: "same", expiresAt: exp };
      prisma.creditNote.findFirst.mockResolvedValue(note);

      await service.updateCreditNote("cn-1", { reason: "same", expiresAt: exp.toISOString() }, "u");
      await service.updateCreditNote("cn-1", {}, "u");

      expect(prisma.creditNote.update).not.toHaveBeenCalled();
      expect(prisma.auditLog.create).not.toHaveBeenCalled();
    });

    it("only the fields that actually change reach the update and the audit row", async () => {
      prisma.creditNote.findFirst.mockResolvedValueOnce({
        id: "cn-1",
        status: "ISSUED",
        reason: "same",
        expiresAt: null,
      });
      prisma.creditNote.update.mockResolvedValueOnce({ id: "cn-1" });
      await service.updateCreditNote(
        "cn-1",
        { reason: "same", expiresAt: "2031-05-01T00:00:00.000Z" },
        "u",
      );
      expect(prisma.creditNote.update.mock.calls[0][0].data).toEqual({
        expiresAt: new Date("2031-05-01T00:00:00.000Z"),
      });
      expect(prisma.auditLog.create.mock.calls[0][0].data.meta).toEqual(
        expect.objectContaining({
          v: 1,
          before: { expiresAt: null },
          after: { expiresAt: new Date("2031-05-01T00:00:00.000Z") },
        }),
      );
    });

    // SA-608 follow-up: the no-op filter runs BEFORE the status / past-date checks, so re-saving an
    // unchanged expiry on an applied (or already-expired) note is a quiet no-op, not a 400.
    it("re-saving an UNCHANGED expiresAt is a no-op even when the note is APPLIED or the date is past", async () => {
      const past = new Date("2020-01-01T00:00:00.000Z");
      prisma.creditNote.findFirst.mockResolvedValue({
        id: "cn-1",
        status: "APPLIED",
        reason: "r",
        expiresAt: past,
      });

      await service.updateCreditNote("cn-1", { expiresAt: past.toISOString(), reason: "r" }, "u");

      expect(prisma.creditNote.update).not.toHaveBeenCalled();
      expect(prisma.auditLog.create).not.toHaveBeenCalled();
    });

    it("#2848: an expiry change on a note whose source invoice was deleted is a 409; a reason edit still works", async () => {
      prisma.creditNote.findFirst.mockResolvedValue({
        id: "cn-1",
        status: "ISSUED",
        reason: "r",
        expiresAt: null,
      });
      prisma.auditLog.findFirst.mockResolvedValue({ id: "al-1" });

      await expect(
        service.updateCreditNote("cn-1", { expiresAt: "2999-01-01T00:00:00.000Z" }, "u"),
      ).rejects.toThrow(/source invoice was deleted/);
      expect(prisma.creditNote.update).not.toHaveBeenCalled();
      // PR-C: the refusal carries the typed code (the UI maps it to fixed copy), not just the text.
      const err: any = await service
        .updateCreditNote("cn-1", { expiresAt: "2999-01-01T00:00:00.000Z" }, "u")
        .catch((e: unknown) => e);
      expect(err?.getStatus?.()).toBe(409);
      expect(codeOf(err)).toBe(CODES.CREDIT_NOTE_SOURCE_GONE);

      prisma.creditNote.update.mockResolvedValue({ id: "cn-1", reason: "new" });
      await service.updateCreditNote("cn-1", { reason: "new" }, "u");
      expect(prisma.creditNote.update).toHaveBeenCalledTimes(1);
    });

    it("insertCreditNoteInTx rounds the amount to cents on the write", async () => {
      prisma.creditNote.create.mockResolvedValue({ id: "cn-new" });
      await service.insertCreditNoteInTx(
        prisma,
        {
          creditNoteNumber: "CN-1",
          customerId: "c1",
          amount: 19.999,
          expiresAt: null,
        },
        [],
        null,
        { id: "c1" },
        [],
      );
      expect(prisma.creditNote.create.mock.calls[0][0].data.amount).toBe(20);
    });

    it("PR-C: the PATCH refusals carry their CREDIT_NOTE_* code", async () => {
      prisma.creditNote.findFirst.mockResolvedValueOnce({ id: "cn-1", status: "VOID" });
      expect(
        codeOf(await service.updateCreditNote("cn-1", { reason: "x" }).catch((e: unknown) => e)),
      ).toBe(CODES.CREDIT_NOTE_VOID_NOT_EDITABLE);

      prisma.creditNote.findFirst.mockResolvedValueOnce({
        id: "cn-1",
        status: "APPLIED",
        expiresAt: null,
      });
      expect(
        codeOf(
          await service
            .updateCreditNote("cn-1", { expiresAt: "2999-01-01T00:00:00.000Z" })
            .catch((e: unknown) => e),
        ),
      ).toBe(CODES.CREDIT_NOTE_EXPIRY_NOT_EDITABLE);

      prisma.creditNote.findFirst.mockResolvedValueOnce({
        id: "cn-1",
        status: "ISSUED",
        expiresAt: null,
      });
      expect(
        codeOf(
          await service
            .updateCreditNote("cn-1", { expiresAt: "2020-01-01T00:00:00.000Z" })
            .catch((e: unknown) => e),
        ),
      ).toBe(CODES.CREDIT_NOTE_EXPIRY_PAST);
    });

    it("throws NotFound for an unknown credit note id", async () => {
      prisma.creditNote.findFirst.mockResolvedValueOnce(null);
      await expect(service.updateCreditNote("cn-missing", { reason: "x" })).rejects.toThrow(
        /not found/i,
      );
    });
  });
});

// ─── T4 unit pin — REG-B267 (cause-ruling.md §2 D2, bug-test-plan.md T4) ───
//
// nextCnNumber's `orderBy { creditNoteNumber: "desc" }` TEXT scan (permanent
// wall past 9999, cross-tenant on a null request tenant) is replaced by a
// standalone `numbering.reserveNext("CREDIT_NOTE", { year, tenantId })` call,
// hoisted ABOVE the SERIALIZABLE `tenantTransaction` — never `{ tx }`, since a
// blocked counter UPDATE aborts under SERIALIZABLE instead of waiting
// (cause-refutation.md §2.1 CORRECTION 1). TODAY create() has no NumberingService
// dependency at all and still scans tx.creditNote.findFirst, so this fails on
// the uncalled mock's own value (0 calls), not an unresolved import or a stub.
describe("CreditNotesService — REG-B267 pin: numbering reservation", () => {
  let service: CreditNotesService;
  let prisma: ReturnType<typeof createMockPrisma>;
  let mockNumbering: { reserveNext: jest.Mock };

  beforeEach(async () => {
    prisma = createMockPrisma();
    mockNumbering = { reserveNext: jest.fn().mockResolvedValue("CN-2026-0001") };
    const mod = await Test.createTestingModule({
      providers: [
        CreditNotesService,
        { provide: PrismaService, useValue: prisma },
        { provide: RouteFlowGateway, useValue: { emitCreditNoteCreated: jest.fn() } },
        {
          provide: RegulatedLedgerService,
          useValue: {
            reverseCreditNoteEntries: jest.fn().mockResolvedValue(undefined),
            unreverseCreditNoteEntries: jest.fn().mockResolvedValue(undefined),
            settleRegulatedLedger: jest.fn().mockResolvedValue({ written: 0, amendedPeriod: null }),
          },
        },
        {
          provide: CommissionEngineService,
          useValue: {
            syncInvoiceCommissionSafe: jest.fn().mockResolvedValue(undefined),
            syncOrderInvoices: jest.fn().mockResolvedValue(undefined),
            removeInvoiceCommission: jest.fn().mockResolvedValue(undefined),
          },
        },
        // B267 harness note (cause-refutation.md §8): CreditNotesService gains a
        // NumberingService constructor parameter once P1/P2 land — the service
        // does not inject it yet, so this provider is unused by today's code and
        // only backs the pin below.
        { provide: NumberingService, useValue: mockNumbering },
      ],
    }).compile();
    service = mod.get(CreditNotesService);
    // REG-B267-E: create() now reads the customer through the tenant-scoped
    // `forTenant().customer.findFirst` BEFORE reserving a number, so every
    // create-path test needs an in-tenant customer to get past that gate.
    prisma.customer.findFirst.mockResolvedValue({ id: "c1", businessName: "Acme Retail" });
    prisma.creditNote.create.mockImplementation((args: any) =>
      Promise.resolve({ id: "cn-pin-1", ...args.data, customer: {} }),
    );
  });

  it('create() reserves the number via numbering.reserveNext("CREDIT_NOTE", { year, tenantId }) BEFORE opening the tenantTransaction', async () => {
    await service.create({ customerId: "c1", amount: 25 });

    expect(mockNumbering.reserveNext).toHaveBeenCalledWith(
      "CREDIT_NOTE",
      expect.objectContaining({ year: new Date().getFullYear(), tenantId: "test-tenant" }),
    );

    const reserveOrder = mockNumbering.reserveNext.mock.invocationCallOrder[0];
    const txOrder = prisma.tenantTransaction.mock.invocationCallOrder[0];
    expect(reserveOrder).toBeLessThan(txOrder);

    // The VALUE oracle, not just the wiring: the string reserveNext handed back
    // is the one written as creditNoteNumber. Without this, a fix that calls
    // reserveNext and then still writes its own scanned number would satisfy the
    // call assertions above for the wrong reason.
    expect(prisma.creditNote.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ creditNoteNumber: "CN-2026-0001" }),
      }),
    );
  });

  // REG-B267 tenant gate: `forTenant()` returns the UNSCOPED client when the
  // ambient tenant is null, so a null-tenant create must be refused BEFORE any
  // read — otherwise the caller gets another tenant's invoice figures in the
  // 400 body (cause-ruling.md §2 D2: "null → the service throws").
  it("REG-B267 null tenant: create() refuses before reading anything and reserves no number", async () => {
    prisma.getTenantId.mockReturnValue(null);

    await expect(service.create({ customerId: "c1", amount: 25 })).rejects.toThrow(
      new BadRequestException("A tenant context is required."),
    );

    expect(prisma.invoice.findUnique).not.toHaveBeenCalled();
    expect(prisma.invoice.findFirst).not.toHaveBeenCalled();
    expect(prisma.customer.findFirst).not.toHaveBeenCalled();
    expect(mockNumbering.reserveNext).not.toHaveBeenCalled();
  });

  // REG-B267 customer gate: the response's customer summary is read on the
  // tenant-scoped `findFirst` ahead of the reservation, so a customerId owned by
  // another tenant 404s and burns no number instead of producing a credit note
  // bound to a foreign customer (and leaking that tenant's businessName).
  it("REG-B267 foreign customer: create() 404s and reserves no number when the customer is not in the tenant", async () => {
    prisma.customer.findFirst.mockResolvedValue(null);

    await expect(
      service.create({ customerId: "c-other-tenant", amount: 25 }),
    ).rejects.toBeInstanceOf(NotFoundException);

    expect(mockNumbering.reserveNext).not.toHaveBeenCalled();
    expect(prisma.creditNote.create).not.toHaveBeenCalled();
  });

  // REG-B267 P2002: the catch spans five statements, so only a violation whose
  // constraint names creditNoteNumber is a number conflict. (a)/(b) are the two
  // shapes Prisma emits for that constraint; (c) proves a different unique is
  // NOT relabelled as a retryable numbering conflict.
  it("REG-B267 P2002 (a): the pg adapter's constraint.index (no meta.target) maps to ConflictException", async () => {
    prisma.creditNote.create.mockRejectedValue({
      code: "P2002",
      meta: {
        driverAdapterError: {
          cause: { constraint: { index: "CreditNote_tenantId_creditNoteNumber_key" } },
        },
      },
    });

    await expect(service.create({ customerId: "c1", amount: 25 })).rejects.toBeInstanceOf(
      ConflictException,
    );
  });

  it("REG-B267 P2002 (b): a constraint-name target maps to ConflictException", async () => {
    prisma.creditNote.create.mockRejectedValue({
      code: "P2002",
      meta: { target: "CreditNote_tenantId_creditNoteNumber_key" },
    });

    await expect(service.create({ customerId: "c1", amount: 25 })).rejects.toBeInstanceOf(
      ConflictException,
    );
  });

  it("REG-B267 P2002 (c): a NON-numbering unique propagates as the original error", async () => {
    const err = { code: "P2002", meta: { target: ["creditNoteId", "productId"] } };
    prisma.creditNote.create.mockRejectedValue(err);

    await expect(service.create({ customerId: "c1", amount: 25 })).rejects.toBe(err);
  });

  // F1 (cause-ruling.md §2 D2 follow-up, findings #0 real=true sev=minor on run
  // 57): the SERIALIZABLE tx's aggregate-then-insert into CreditNote is a
  // textbook rw-antidependency — PostgreSQL SSI cancels one concurrent racer
  // with 40001, which Prisma raises as P2034. `tenantTransaction` is a bare
  // `$transaction` with no retry, so this used to escape as a raw 500 with the
  // standalone-reserved number already burned. These two pins prove the bounded
  // retry: the SAME number survives a transient P2034 (F), and exhausting the
  // budget maps to a 409 rather than letting the raw error out (G).
  it("REG-B267-F retries P2034 with the same number", async () => {
    const p2034 = {
      code: "P2034",
      message:
        "Transaction failed due to a write conflict or a deadlock. Please retry your transaction.",
    };
    prisma.tenantTransaction.mockImplementationOnce(() => Promise.reject(p2034));

    const result = await service.create({ customerId: "c1", amount: 25 });

    expect(mockNumbering.reserveNext).toHaveBeenCalledTimes(1);
    expect(prisma.tenantTransaction).toHaveBeenCalledTimes(2);
    expect(result.creditNoteNumber).toBe("CN-2026-0001");
    expect(prisma.creditNote.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ creditNoteNumber: "CN-2026-0001" }),
      }),
    );
  });

  it("REG-B267-G exhausts to 409", async () => {
    const p2034 = {
      code: "P2034",
      message:
        "Transaction failed due to a write conflict or a deadlock. Please retry your transaction.",
    };
    prisma.tenantTransaction.mockImplementation(() => Promise.reject(p2034));

    await expect(service.create({ customerId: "c1", amount: 25 })).rejects.toEqual(
      new ConflictException("Concurrent credit memo for this invoice, please retry"),
    );

    // One reservation, three exhausted transaction attempts (max) — never a
    // second reserveNext call burning a second number for the same request.
    expect(mockNumbering.reserveNext).toHaveBeenCalledTimes(1);
    expect(prisma.tenantTransaction).toHaveBeenCalledTimes(3);
  });

  // T1e: a no-invoice create queues per business BEFORE its Serializable tx opens; an invoice-linked one has its
  // Invoice row lock and never takes the session lock.
  describe("T1e the no-invoice create lock", () => {
    beforeEach(() => (withAdvisoryLock as jest.Mock).mockClear());

    it("T3: a create with no invoice takes the credit-note-create lock once, before tenantTransaction", async () => {
      const order: string[] = [];
      (withAdvisoryLock as jest.Mock).mockImplementationOnce(
        async (_o: unknown, fn: () => Promise<unknown>) => {
          order.push("lock");
          return { acquired: true, value: await fn() };
        },
      );
      prisma.tenantTransaction.mockImplementationOnce(async (fn: any) => {
        order.push("tx");
        return fn(prisma);
      });
      await service.create({ customerId: "c1", amount: 25 });
      expect(withAdvisoryLock).toHaveBeenCalledTimes(1);
      expect((withAdvisoryLock as jest.Mock).mock.calls[0][0]).toMatchObject({
        family: "credit-note-create",
        mode: "wait",
      });
      expect(order).toEqual(["lock", "tx"]);
    });

    it("T3: a create with an invoice never takes it", async () => {
      prisma.invoice.findFirst.mockResolvedValue({
        id: "inv-1",
        customerId: "c1",
        total: 1000,
        status: "SENT",
      });
      await service
        .create({ customerId: "c1", invoiceId: "inv-1", amount: 25 })
        .catch(() => undefined);
      expect(withAdvisoryLock).not.toHaveBeenCalled();
    });

    it("T4: a lock wait timeout is the same 409 as an exhausted retry, after one reservation", async () => {
      (withAdvisoryLock as jest.Mock).mockImplementationOnce(async () => {
        throw new LockTimeoutError("credit-note-create", "t", 10_000);
      });
      await expect(service.create({ customerId: "c1", amount: 25 })).rejects.toEqual(
        new ConflictException("Concurrent credit memo for this invoice, please retry"),
      );
      expect(prisma.tenantTransaction).not.toHaveBeenCalled();
    });
  });

  // Found live by REG-B267-H (DB lane, credit-note-numbering.db.spec.ts) under
  // real concurrent load: Prisma 7's driver-adapter engine (@prisma/adapter-pg)
  // can surface the SAME SQLSTATE 40001/40P01 conflict as a raw
  // `DriverAdapterError` (name: "DriverAdapterError", message/cause.kind:
  // "TransactionWriteConflict") INSTEAD OF the fully-wrapped
  // `PrismaClientKnownRequestError { code: "P2034" }` the two pins above cover
  // — observed escaping unwrapped even while a sibling racer in the same run
  // got the P2034 shape for the identical conflict. Without this shape in
  // `isSerializationFailure`, that racer's error skipped the retry entirely
  // and escaped as a raw 500.
  it("REG-B267-F (driver-adapter shape) retries a raw DriverAdapterError TransactionWriteConflict with the same number", async () => {
    const driverAdapterErr = Object.assign(new Error("TransactionWriteConflict"), {
      name: "DriverAdapterError",
      cause: { kind: "TransactionWriteConflict" },
    });
    prisma.tenantTransaction.mockImplementationOnce(() => Promise.reject(driverAdapterErr));

    const result = await service.create({ customerId: "c1", amount: 25 });

    expect(mockNumbering.reserveNext).toHaveBeenCalledTimes(1);
    expect(prisma.tenantTransaction).toHaveBeenCalledTimes(2);
    expect(result.creditNoteNumber).toBe("CN-2026-0001");
  });

  // Opus re-check fix (REG-B267-I): `validateAndBuildCnItems`'s in-tx cap check
  // can reject with a `BadRequestException` whose message legitimately quotes a
  // code-looking number ("(40001)" here is part of the CENTS figure, not a
  // SQLSTATE) — the old `isSerializationFailure` matched that substring and
  // retried a validated 400 as if it were a transient conflict. An HttpException
  // must never be classified as a serialization failure: one attempt, the 400
  // propagates unchanged, and the bounded backoff never sleeps.
  it("REG-B267-I in-tx 400 is not retried", async () => {
    const rejection = new BadRequestException(
      "Credit memo amount (40001) would exceed invoice total",
    );
    prisma.tenantTransaction.mockImplementation(() => Promise.reject(rejection));

    await expect(service.create({ customerId: "c1", amount: 25 })).rejects.toBe(rejection);

    expect(mockNumbering.reserveNext).toHaveBeenCalledTimes(1);
    expect(prisma.tenantTransaction).toHaveBeenCalledTimes(1);
    expect(prisma.creditNote.create).not.toHaveBeenCalled();
  });
});

describe("CreditNotesService.findOneForUser: where the memo went (W-1473 U1)", () => {
  const read = async (role: string) => {
    const prisma = createMockPrisma();
    prisma.creditNote.findUnique.mockResolvedValue({
      id: "cn-1",
      tenantId: "t-1",
      customerId: "cust-1",
      amount: 100,
      amountUsed: 20,
    });
    prisma.customer.findFirst.mockResolvedValue({ id: "cust-1" });
    prisma.customerRefund.findMany.mockResolvedValue([]);
    prisma.invoicePayment.findMany.mockResolvedValue([
      {
        id: "u-1",
        creditNoteId: "cn-1",
        invoiceId: "inv-9",
        invoice: { invoiceNumber: "INV-9" },
        amount: 20,
        status: "PAID",
        paidAt: new Date("2026-12-03T15:00:00Z"),
      },
    ]);
    const service = Object.create(CreditNotesService.prototype) as CreditNotesService;
    (service as any).prisma = prisma;
    return service.findOneForUser("cn-1", { sub: "u1", role } as any) as Promise<any>;
  };

  it("a staff memo read lists the memo's uses; a CUSTOMER read has no uses key", async () => {
    const staff = await read("OPERATOR");
    expect(staff.uses).toEqual([
      expect.objectContaining({ invoiceNumber: "INV-9", amount: 20, status: "LIVE" }),
    ]);
    expect(staff.usesMore).toBe(0);
    const buyer = await read("CUSTOMER");
    expect(buyer).not.toHaveProperty("uses");
    expect(buyer).not.toHaveProperty("usesMore");
  });
});
