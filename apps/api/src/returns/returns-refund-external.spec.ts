/**
 * SA-740r/r2 (R20-2): a STANDARD return resolved as a recorded cash/card/check refund (`processRefund` with method
 * EXTERNAL_REFUND) needs its order's creditable invoices PAID IN FULL, the same rule and the same code as the inline
 * refund (409 REFUND_NEEDS_PAID_INVOICE), via ONE resolver + ONE predicate (`resolveRefundInvoiceIds` +
 * `sourcesAreRefundable`). VOID / WRITTEN_OFF invoices are not part of the set; zero creditable invoices is a 409; paid with
 * store credit is store credit only (F4). The check runs under the Return, Order and Invoice locks in the SAME transaction as
 * the claim, which also carries the optional tender (`Return.refundTender`, CARD is CREDIT_CARD). Before this the B53 escape
 * hatch resolved an EXTERNAL_REFUND on a VOID-only or partly paid order (200 REFUNDED).
 */
import { Test } from "@nestjs/testing";
import { ConflictException } from "@nestjs/common";
import { ReturnsService } from "./returns.service";
import { PrismaService } from "../prisma/prisma.service";
import { RouteFlowGateway } from "../gateways/routeflow.gateway";
import { RegulatedLedgerService } from "../regulated/regulated-ledger.service";
import { CreditNotesService } from "../credit-notes/credit-notes.service";
import { NumberingService } from "../import/numbering.service";
import { createMockPrisma } from "../testing/prisma-mock";

type Pay = { amount: number; status: string; method: string };
type Inv = { id: string; status: string; total: number; payments: Pay[] };

const paidCash = (total: number): Pay[] => [{ amount: total, status: "PAID", method: "CASH" }];

describe("ReturnsService.processRefund EXTERNAL_REFUND: paid-in-full, locked, tender (SA-740r2)", () => {
  let service: ReturnsService;
  let prisma: ReturnType<typeof createMockPrisma>;
  let creditNotesCreate: jest.Mock;
  let raw: Array<{ text: string; values: unknown[] }>;
  let invoices: Inv[];

  beforeEach(async () => {
    prisma = createMockPrisma();
    creditNotesCreate = jest.fn();
    raw = [];
    prisma.tenantTransaction.mockImplementation((fn: any) =>
      fn({
        ...prisma,
        $executeRaw: jest.fn((strings: TemplateStringsArray, ...values: unknown[]) => {
          raw.push({ text: strings.join("?").replace(/\s+/g, " ").trim(), values });
          return Promise.resolve(0);
        }),
      }),
    );
    invoices = [{ id: "inv-1", status: "SENT", total: 100, payments: paidCash(100) }];
    // the resolver (by order) and the state reader (by ids) both read invoices; honour both where shapes
    prisma.invoice.findMany.mockImplementation(async ({ where }: any) => {
      if (where?.id?.in) return invoices.filter((i) => where.id.in.includes(i.id));
      const notIn: string[] = where?.status?.notIn ?? [];
      return invoices
        .filter((i) => !notIn.includes(i.status))
        .map((i) => ({ id: i.id, total: i.total }));
    });
    prisma.return.updateMany.mockResolvedValue({ count: 1 });
    prisma.return.findFirst.mockResolvedValue({ id: "ret-1", status: "RECEIVED" });
    // SA-749r2 item 9: the cash applied to the order (the cap reads it under the locks): $100 in cash on ord-1
    prisma.invoicePayment.findMany.mockResolvedValue([
      { amount: 100, invoice: { orderId: "ord-1" } },
    ]);
    const mod = await Test.createTestingModule({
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
        { provide: CreditNotesService, useValue: { create: creditNotesCreate } },
        { provide: NumberingService, useValue: { reserveNext: jest.fn() } },
      ],
    }).compile();
    service = mod.get(ReturnsService);
  });

  /** A RECEIVED STANDARD return of 2 of product p1 on an order whose invoice lines carry the price. */
  function setReturn(
    over: {
      counterSale?: boolean;
      registerKey?: string | null;
      fulfillPath?: string;
      invoiceStatus?: string;
    } = {},
  ) {
    prisma.return.findUnique.mockImplementation(async (args: any) => {
      if (args?.include?.order) {
        return {
          id: "ret-1",
          returnNumber: "RET-1",
          status: "RECEIVED",
          kind: "STANDARD",
          customerId: "cust-1",
          orderId: "ord-1",
          items: [{ productId: "p1", qty: 2 }],
          order: {
            id: "ord-1",
            orderNumber: "ORD-1",
            counterSale: over.counterSale ?? false,
            registerKey: over.registerKey ?? null,
            fulfillPath: over.fulfillPath ?? "DELIVERY",
            invoices: [
              {
                id: "inv-1",
                invoiceNumber: "INV-1",
                status: over.invoiceStatus ?? "SENT",
                total: 100,
                taxAmount: 0,
                discount: 0,
                items: [{ productId: "p1", qty: 10, subtotal: 100 }],
              },
            ],
            lineItems: [{ productId: "p1", qty: 10, unitPrice: 10, subtotal: 100 }],
          },
        };
      }
      return { id: "ret-1", status: "REFUNDED", refundMethod: "EXTERNAL_REFUND", refundAmount: 20 };
    });
  }

  const codeOf = async (p: Promise<unknown>) =>
    p.then(
      () => null,
      (e: any) => e?.getResponse?.()?.code ?? e?.constructor?.name ?? null,
    );
  const refund = (dto: Record<string, unknown> = {}) =>
    service.processRefund("ret-1", { method: "EXTERNAL_REFUND", ...dto } as any);

  it("paid in full: records the refund inside ONE transaction (the claim carries refundedAt and the amount)", async () => {
    setReturn();
    await expect(refund()).resolves.toBeDefined();
    expect(prisma.tenantTransaction).toHaveBeenCalledTimes(1);
    expect(prisma.return.updateMany).toHaveBeenCalledWith({
      where: { id: "ret-1", status: "RECEIVED", refundedAt: null, creditNoteId: null },
      data: {
        status: "REFUNDED",
        refundMethod: "EXTERNAL_REFUND",
        refundAmount: 20,
        refundedAt: expect.any(Date),
        creditSubtotal: 20,
        creditTax: 0,
        creditCategoryTax: 0,
        refundTender: null, // no tender sent: unknown (tenderKnown false)
      },
    });
    expect(creditNotesCreate).not.toHaveBeenCalled();
  });

  describe("R20-2: 409 REFUND_NEEDS_PAID_INVOICE, nothing written", () => {
    it.each([
      [
        "a VOID-only order (the B53 escape hatch)",
        [{ id: "inv-1", status: "VOID", total: 100, payments: paidCash(100) }],
      ],
      [
        "a WRITTEN_OFF-only order",
        [{ id: "inv-1", status: "WRITTEN_OFF", total: 100, payments: [] }],
      ],
      ["an unpaid invoice", [{ id: "inv-1", status: "SENT", total: 100, payments: [] }]],
      [
        "a partly paid invoice",
        [{ id: "inv-1", status: "PARTIAL", total: 100, payments: paidCash(40) }],
      ],
      [
        "only a PENDING payment",
        [
          {
            id: "inv-1",
            status: "SENT",
            total: 100,
            payments: [{ amount: 100, status: "PENDING", method: "CHECK" }],
          },
        ],
      ],
      ["an order with no invoice at all", []],
    ] as Array<[string, Inv[]]>)("%s", async (_label, set) => {
      invoices = set;
      setReturn({ invoiceStatus: set[0]?.status });
      expect(await codeOf(refund())).toBe("REFUND_NEEDS_PAID_INVOICE");
      expect(prisma.return.updateMany).not.toHaveBeenCalled();
    });

    it("the 409 tells the operator the exits: store credit when billable, else cancel the return (never 'outside RouteFlow')", async () => {
      invoices = [{ id: "inv-1", status: "VOID", total: 100, payments: [] }];
      setReturn({ invoiceStatus: "VOID" });
      const err: any = await refund().catch((e) => e);
      expect(err).toBeInstanceOf(ConflictException);
      const message: string = err.getResponse().message;
      expect(message).toMatch(/store credit/i);
      expect(message).toMatch(/cancel the return/i);
      expect(message).not.toMatch(/outside RouteFlow/i);
    });
  });

  it("a VOID invoice beside a paid one is not part of the set: the paid one decides", async () => {
    invoices = [
      { id: "inv-void", status: "VOID", total: 100, payments: [] },
      { id: "inv-1", status: "PAID", total: 100, payments: paidCash(100) },
    ];
    setReturn();
    await expect(refund()).resolves.toBeDefined();
  });

  it("F4: paid with store credit means store credit only: 409 REFUND_PAID_WITH_STORE_CREDIT", async () => {
    invoices = [
      {
        id: "inv-1",
        status: "PAID",
        total: 100,
        payments: [{ amount: 100, status: "PAID", method: "CREDIT_NOTE" }],
      },
    ];
    setReturn();
    expect(await codeOf(refund())).toBe("REFUND_PAID_WITH_STORE_CREDIT");
    expect(prisma.return.updateMany).not.toHaveBeenCalled();
  });

  it("the CREDIT_NOTE (store credit) path is untouched by the paid-in-full rule", async () => {
    invoices = [{ id: "inv-1", status: "SENT", total: 100, payments: [] }];
    setReturn({ invoiceStatus: "SENT" });
    creditNotesCreate.mockResolvedValue({ id: "cn-1" });
    await expect(
      service.processRefund("ret-1", { method: "CREDIT_NOTE" } as any),
    ).resolves.toBeDefined();
    expect(creditNotesCreate).toHaveBeenCalledTimes(1);
  });

  describe("one tender vocabulary in the response (SA-740r2 item 8)", () => {
    it("the stored CREDIT_CARD is answered as CARD, like the inline refund; a null stays null", async () => {
      setReturn();
      const base = prisma.return.findUnique.getMockImplementation()!;
      for (const [stored, shown] of [
        ["CREDIT_CARD", "CARD"],
        ["CASH", "CASH"],
        ["CHECK", "CHECK"],
        [null, null],
      ] as const) {
        prisma.return.findUnique.mockImplementation(async (args: any) =>
          args?.include?.order
            ? base(args)
            : {
                id: "ret-1",
                status: "REFUNDED",
                refundMethod: "EXTERNAL_REFUND",
                refundTender: stored,
              },
        );
        const out: any = await refund({ tender: shown ?? undefined });
        expect(out.refundTender).toBe(shown);
      }
    });
  });

  describe("the tender", () => {
    it.each([
      ["CASH", "CASH"],
      ["CARD", "CREDIT_CARD"],
      ["CHECK", "CHECK"],
    ])("%s is written in the claim as %s", async (tender, column) => {
      setReturn();
      await refund({ tender });
      expect(prisma.return.updateMany.mock.calls[0][0].data.refundTender).toBe(column);
    });
  });

  describe("SA-758 CR-2: refundedAt is the DATABASE clock", () => {
    it("the claim stamps refundedAt with the transaction's clock_timestamp()", async () => {
      const dbTime = new Date("2026-10-08T20:00:00.123Z");
      setReturn({ counterSale: true });
      const q = jest.fn().mockResolvedValue([{ now: dbTime }]);
      const base = prisma.tenantTransaction.getMockImplementation()!;
      prisma.tenantTransaction.mockImplementation((fn: any) =>
        base((tx: any) => fn({ ...tx, $queryRaw: q })),
      );
      await refund();
      expect(prisma.return.updateMany.mock.calls[0][0].data.refundedAt).toEqual(dbTime);
      expect(raw[1].text).toMatch(/pg_advisory_xact_lock_shared/);
    });
  });

  describe("SA-749r2 item 9: the cash cap applies to the STANDARD refund too", () => {
    it("a CASH refund above the cash applied to the order (less earlier cash refunds): no amount sent saves the 15.00 left (W-3198); no cash taken stays 409", async () => {
      setReturn();
      prisma.invoicePayment.findMany.mockResolvedValue([
        { amount: 15, invoice: { orderId: "ord-1" } },
      ]);
      await refund({ tender: "CASH" });
      expect(prisma.return.updateMany.mock.calls[0][0].data).toMatchObject({ refundAmount: 15 });
      prisma.return.updateMany.mockClear();
      prisma.invoicePayment.findMany.mockResolvedValue([]);
      const err: any = await refund({ tender: "CASH" }).catch((e) => e);
      expect(err.getStatus()).toBe(409);
      expect(err.getResponse()).toMatchObject({
        code: "REFUND_EXCEEDS_CASH_PAID",
        maxCashRefund: 0,
        requested: 20,
      });
      expect(prisma.return.updateMany).not.toHaveBeenCalled();
    });

    it("an earlier cash refund of the order (unknown tender counts as cash) reduces the room", async () => {
      setReturn();
      prisma.return.findMany.mockResolvedValue([{ orderId: "ord-1", refundAmount: 90 }]);
      const cash = [{ amount: 95, invoice: { orderId: "ord-1" } }];
      prisma.invoicePayment.findMany.mockResolvedValue(cash);
      // W-3198: the page sends the cash left, and an older figure is asked again; with no amount sent the 5.00 is saved
      const older = await refund({ tender: "CASH", expectedAmount: 20 }).catch((e) => e);
      expect(older.getResponse()).toMatchObject({ code: "REFUND_AMOUNT_CHANGED", amount: 5 });
      expect(prisma.return.updateMany).not.toHaveBeenCalled();
      for (const sent of [{ expectedAmount: 5 }, {}]) {
        prisma.return.updateMany.mockClear();
        await refund({ tender: "CASH", ...sent });
        expect(prisma.return.updateMany.mock.calls[0][0].data).toMatchObject({ refundAmount: 5 });
      }
    });

    it("a COUNTER order with no tender is capped as cash (fail closed): it saves the 15.00 left (W-3198)", async () => {
      setReturn({ counterSale: true });
      prisma.invoicePayment.findMany.mockResolvedValue([
        { amount: 15, invoice: { orderId: "ord-1" } },
      ]);
      await refund({});
      expect(prisma.return.updateMany.mock.calls[0][0].data).toMatchObject({ refundAmount: 15 });
    });

    it("W-829: a Store pickup sale with a stamped register and no tender is capped as cash too: it saves the 15.00 left (W-3198)", async () => {
      setReturn({ counterSale: false, fulfillPath: "PICKUP", registerKey: "main" });
      prisma.invoicePayment.findMany.mockResolvedValue([
        { amount: 15, invoice: { orderId: "ord-1" } },
      ]);
      await refund({});
      const [claim] = prisma.return.updateMany.mock.calls[0];
      expect(Number(claim.data.refundAmount)).toBe(15);
    });

    it("CARD, CHECK and an omitted tender (non-counter order) are not capped", async () => {
      setReturn();
      prisma.invoicePayment.findMany.mockResolvedValue([]);
      for (const dto of [{ tender: "CARD" }, { tender: "CHECK" }, {}]) {
        prisma.return.updateMany.mockClear();
        await expect(refund(dto)).resolves.toBeDefined();
      }
    });
  });

  describe("a tender belongs to a recorded refund only; a tenantless session is refused", () => {
    it.each([{ method: "CREDIT_NOTE", tender: "CASH" }, { tender: "CARD" }])(
      "store credit with a tender is a 400 before anything is read or written (%j)",
      async (dto) => {
        setReturn();
        const err: any = await service.processRefund("ret-1", dto as any).catch((e) => e);
        expect(err.getStatus()).toBe(400);
        expect(err.message).toMatch(/tender/i);
        expect(prisma.return.findUnique).not.toHaveBeenCalled();
        expect(prisma.return.updateMany).not.toHaveBeenCalled();
        expect(creditNotesCreate).not.toHaveBeenCalled();
      },
    );

    it("row 59: a tenantless session is 403 REFUND_NOT_ALLOWED before any read", async () => {
      prisma.getTenantId.mockReturnValue(null);
      setReturn();
      expect(await codeOf(refund())).toBe("REFUND_NOT_ALLOWED");
      expect(prisma.return.findUnique).not.toHaveBeenCalled();
    });
  });

  describe("SA-740r2 item 6: a counter order's refund takes the shared counter-close lock FIRST", () => {
    it("counter order: counter-close (tenant:register), then Return, Order, Invoices", async () => {
      setReturn({ counterSale: true, registerKey: null });
      await refund();
      // SA-737: the bound on every lock wait is set first (it takes no lock), so the close lock wait is bounded too
      expect(raw[0].text).toMatch(/set_config\('lock_timeout'/);
      expect(raw[1].text).toBe(
        "SELECT pg_advisory_xact_lock_shared(hashtext('counter-close'), hashtext(?))",
      );
      expect(raw[1].values).toEqual(["test-tenant:main"]);
      expect(raw).toHaveLength(6); // + the claim's invoice write (SA-1091)
      expect(raw[2].text).toMatch(/FROM "Return" WHERE id/);
    });

    it("SA-750r3: a refund dated inside a closed window of the register is 409 COUNTER_SALE_DAY_CLOSED and the claim is never made", async () => {
      setReturn({ counterSale: true, registerKey: "till-2" });
      prisma.counterDayClose.findFirst.mockResolvedValue({ id: "close-1" });
      expect(await codeOf(refund())).toBe("COUNTER_SALE_DAY_CLOSED");
      expect(prisma.counterDayClose.findFirst.mock.calls[0][0].where).toMatchObject({
        tenantId: "test-tenant",
        registerKey: "till-2",
        reopenedAt: null,
      });
      expect(prisma.return.updateMany).not.toHaveBeenCalled();
    });

    it("SA-750r3: a refund outside every closed window (or a non-counter order) is recorded; a non-counter order reads no window", async () => {
      setReturn({ counterSale: true, registerKey: null });
      await expect(refund()).resolves.toBeDefined();
      expect(prisma.return.updateMany).toHaveBeenCalledTimes(1);
      prisma.return.updateMany.mockClear();
      prisma.counterDayClose.findFirst.mockClear();
      prisma.counterDayClose.findFirst.mockResolvedValue({ id: "close-1" });
      setReturn({ counterSale: false });
      await expect(refund()).resolves.toBeDefined();
      expect(prisma.counterDayClose.findFirst).not.toHaveBeenCalled();
    });

    it("W-829 / SA-932 F: a walk-in Store pickup sale with a stamped register takes the same close lock and window check", async () => {
      setReturn({ counterSale: false, fulfillPath: "PICKUP", registerKey: "till-2" });
      prisma.counterDayClose.findFirst.mockResolvedValue({ id: "close-1" });
      expect(await codeOf(refund({ tender: "CASH" }))).toBe("COUNTER_SALE_DAY_CLOSED");
      expect(raw[1].text).toBe(
        "SELECT pg_advisory_xact_lock_shared(hashtext('counter-close'), hashtext(?))",
      );
      expect(raw[1].values).toEqual(["test-tenant:till-2"]);
      expect(prisma.counterDayClose.findFirst.mock.calls[0][0].where).toMatchObject({
        tenantId: "test-tenant",
        registerKey: "till-2",
        reopenedAt: null,
      });
      expect(prisma.return.updateMany).not.toHaveBeenCalled();
    });

    it("W-829: a Store pickup refund on an open day is recorded under the lock", async () => {
      setReturn({ counterSale: false, fulfillPath: "PICKUP", registerKey: "till-2" });
      await expect(refund({ tender: "CASH" })).resolves.toBeDefined();
      expect(prisma.return.updateMany).toHaveBeenCalledTimes(1);
      expect(raw[1].values).toEqual(["test-tenant:till-2"]);
    });

    it("W-829: a pickup never handed over at a till, and a stamped route order, are not till events", async () => {
      for (const over of [
        { fulfillPath: "PICKUP", registerKey: null },
        { fulfillPath: "ROUTE", registerKey: "till-2" },
      ]) {
        prisma.return.updateMany.mockClear();
        prisma.counterDayClose.findFirst.mockClear();
        prisma.counterDayClose.findFirst.mockResolvedValue({ id: "close-1" });
        setReturn({ counterSale: false, ...over });
        await expect(refund({ tender: "CASH" })).resolves.toBeDefined();
        expect(prisma.counterDayClose.findFirst).not.toHaveBeenCalled();
        expect(raw.some((c) => c.text.includes("counter-close"))).toBe(false);
      }
    });

    it("a named register is keyed tenant:register; refundedAt is set after the lock (the claim is the last write)", async () => {
      setReturn({ counterSale: true, registerKey: "till-2" });
      await refund();
      expect(raw[1].values).toEqual(["test-tenant:till-2"]);
      expect(prisma.return.updateMany.mock.invocationCallOrder[0]).toBeGreaterThan(0);
    });
  });

  describe("lock order inside the claim's transaction", () => {
    it("Return, then the order, then the order's creditable invoices; the paid-in-full read follows the invoice lock", async () => {
      setReturn();
      await refund();
      expect(raw.map((r) => r.text)).toEqual([
        expect.stringMatching(/set_config\('lock_timeout'/),
        expect.stringMatching(/FROM "Return" WHERE id = \? AND .* FOR UPDATE/),
        expect.stringMatching(/FROM "Order" WHERE id IN \(.*\).*ORDER BY id FOR UPDATE/),
        expect.stringMatching(/FROM "Invoice" WHERE id IN \(.*\).*ORDER BY id FOR UPDATE/),
        // SA-1091: the claim then WRITES the locked invoices (a new row version), so a lump credit note that queued behind the
        // same lock re-reads under its Serializable retry and sees this refund
        expect.stringMatching(/^UPDATE "Invoice" SET "updatedAt" = now\(\) WHERE id IN/),
      ]);
    });
  });

  describe("SA-840 R6 (B704 / #1477): a recorded refund hands back what the invoice charged", () => {
    it("REG-B704 R6: a cash refund of the taxed R1 line records 64.00 and freezes the split 50 / 4 / 10 on the Return", async () => {
      // wrong today: refundAmount 50.00 and no split (the customer is short by the 4.00 tax and the 10.00 levy)
      invoices = [{ id: "inv-1", status: "PAID", total: 64, payments: paidCash(64) }];
      prisma.invoicePayment.findMany.mockResolvedValue([
        { amount: 64, invoice: { orderId: "ord-1" } },
      ]);
      prisma.return.findUnique.mockImplementation(async (args: any) =>
        args?.include?.order
          ? {
              id: "ret-1",
              returnNumber: "RET-1",
              status: "RECEIVED",
              kind: "STANDARD",
              customerId: "cust-1",
              orderId: "ord-1",
              items: [{ productId: "p1", qty: 10 }],
              order: {
                id: "ord-1",
                orderNumber: "ORD-1",
                counterSale: false,
                registerKey: null,
                invoices: [
                  {
                    id: "inv-1",
                    invoiceNumber: "INV-1",
                    status: "PAID",
                    total: 64,
                    taxAmount: 14,
                    discount: 0,
                    items: [
                      {
                        id: "li-1",
                        productId: "p1",
                        qty: 10,
                        subtotal: 50,
                        taxRate: 0.08,
                        categoryTaxAmount: 10,
                        systemKind: null,
                        description: "Widget",
                      },
                    ],
                  },
                ],
                lineItems: [{ productId: "p1", qty: 10, unitPrice: 5, subtotal: 50 }],
              },
            }
          : { id: "ret-1", status: "REFUNDED", refundMethod: "EXTERNAL_REFUND" },
      );
      await refund({ tender: "CASH" });
      expect(prisma.return.updateMany.mock.calls[0][0].data).toMatchObject({
        refundAmount: 64,
        creditSubtotal: 50,
        creditTax: 4,
        creditCategoryTax: 10,
        refundTender: "CASH",
      });
      expect(creditNotesCreate).not.toHaveBeenCalled();
    });
  });
});
