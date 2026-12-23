/**
 * F2 (selling restrictions): billing a DRAFT order SELLS its lines. createInvoiceFromOrder and
 * createPartialFromOrder refuse a banned catalog line on a DRAFT order with the engine's standard
 * 409 (assertLinesSellable, channel STAFF) BEFORE a number is reserved, an invoice written, the
 * split flag audited or the deposit mirror SENT. A non-DRAFT order keeps F-05's flag-not-block
 * (invoices.split-restricted-lines.spec.ts).
 */
jest.mock("./invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({ getOrGenerate: jest.fn() })),
}));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));
import { Test } from "@nestjs/testing";
import { ConflictException } from "@nestjs/common";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { InvoicesService } from "./invoices.service";
import { InvoicePdfService } from "./invoice-pdf.service";
import { PrismaService } from "../prisma/prisma.service";
import { NumberingService } from "../import/numbering.service";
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
import { entitlementAuthorityFromEntitlements } from "../testing/entitlement-authority-provider";
import { CommissionEngineService } from "../sales-agents/commission-engine.service";
import { SellingRestrictionsService } from "../selling-restrictions/selling-restrictions.service";
import { EntitlementAuthority } from "../billing/entitlement-authority.service";
import { fillSparseCasBasis } from "./testing/sparse-line-fixtures";

describe("InvoicesService — DRAFT order invoicing is gated (F2)", () => {
  let service: InvoicesService;
  let prisma: ReturnType<typeof createMockPrisma>;

  beforeEach(async () => {
    fillSparseCasBasis(); // #2645: sparse order fixtures vs the CAS basis pin
    prisma = createMockPrisma();
    prisma.invoice.findFirst.mockResolvedValue({ items: [] });
    // #2643: the split bumps each order line's invoicedQty through a CAS updateMany; a mock that
    // matches nothing reads as a concurrent edit (409). Same stub as #2632/#2643's specs.
    prisma.orderItem.updateMany.mockResolvedValue({ count: 1 } as any);
    const module = await Test.createTestingModule({
      providers: [
        { provide: EntitlementAuthority, useValue: { can: jest.fn().mockResolvedValue(false) } },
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
          useValue: {
            emitInvoiceUpdated: jest.fn(),
            emitOrderCreated: jest.fn(),
            emitOrderStatusChanged: jest.fn(),
          },
        },
        { provide: EmailService, useValue: { sendInvoice: jest.fn() } },
        { provide: InvoicePdfService, useValue: { getOrGenerate: jest.fn() } },
        {
          provide: SystemConfigService,
          useValue: {
            get: jest.fn().mockResolvedValue(null),
            getAll: jest.fn().mockResolvedValue({}),
          },
        },
        {
          provide: RegulatedLedgerService,
          useValue: {
            writeSaleEntries: jest.fn(),
            reverseInvoiceEntries: jest.fn(),
            settleRegulatedLedger: jest.fn().mockResolvedValue({ written: 0, amendedPeriod: null }),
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
        {
          provide: MessagingService,
          useValue: { notify: jest.fn().mockResolvedValue([]), notifyEvent: jest.fn() },
        },
        { provide: StorageService, useValue: {} },
        { provide: EntitlementsService, useValue: { hasFlag: jest.fn().mockResolvedValue(false) } },
        entitlementAuthorityFromEntitlements, // #2241: EntitlementAuthority
        {
          provide: CommissionEngineService,
          useValue: {
            syncInvoiceCommissionSafe: jest.fn().mockResolvedValue(undefined),
            syncOrderInvoices: jest.fn().mockResolvedValue(undefined),
            removeInvoiceCommission: jest.fn().mockResolvedValue(undefined),
          },
        },
        {
          provide: NumberingService,
          useValue: { reserveNext: jest.fn().mockResolvedValue("INV-2026-0001") },
        },
      ],
    }).compile();
    service = module.get(InvoicesService);
  });

  const refusal = () =>
    new ConflictException({
      code: API_ERROR_CODES.SELLING_RESTRICTED,
      message: "Cigs cannot be sold",
      blockedLines: [{ productId: "p-a", productName: "Cigs" }],
    });
  const restrictions = () => (service as any).sellingRestrictions;
  let numberSpy: jest.SpyInstance;
  let sendSpy: jest.SpyInstance;

  const setup = (status: string | undefined, banned: boolean, depositMirror = false) => {
    jest.spyOn(service as any, "resolveDefaultTerms").mockResolvedValue({
      dueDays: 30,
      ...(depositMirror ? { effectiveDepositPercent: 50 } : {}),
    });
    jest.spyOn(service as any, "resolveTenantInvoiceDefaults").mockResolvedValue({});
    numberSpy = jest.spyOn(service as any, "generateInvoiceNumber").mockResolvedValue("INV-1");
    sendSpy = jest.spyOn(service, "send").mockResolvedValue({ id: "sent" } as any);
    (service as any).systemConfig.get.mockResolvedValue(depositMirror ? "true" : null);
    prisma.customer.findFirst.mockResolvedValue({ isTaxExempt: false });
    prisma.invoice.aggregate.mockResolvedValue({ _sum: { shippingFee: 0 } });
    prisma.invoice.create.mockImplementation((args: any) =>
      Promise.resolve({ ...args.data, id: "inv-1", items: [], payments: [], customer: {} }),
    );
    restrictions().assertLinesSellable.mockImplementation(() =>
      banned ? Promise.reject(refusal()) : Promise.resolve(undefined),
    );
    // The flag path (non-DRAFT) reads checkLinesSellable: a ban there is flagged, never thrown.
    restrictions().checkLinesSellable.mockResolvedValue(
      banned
        ? {
            outcome: "BLOCK",
            reasons: [{ productId: "p-a", productName: "Cigs", ruleId: "r1", message: "no" }],
          }
        : { outcome: "ALLOW", reasons: [] },
    );
    prisma.order.findUnique.mockResolvedValue({
      id: "ord-1",
      status,
      customerId: "cust-1",
      source: "PHONE", // a staff-authored order: judged on STAFF (the author-channel describe overrides it)
      orderNumber: "ORD",
      subtotal: 20,
      tax: 0,
      shippingFee: 0,
      lineItems: [
        {
          id: "oi-a",
          productId: "p-a",
          qty: 1,
          invoicedQty: 0,
          unitPrice: 10,
          subtotal: 10,
          priceType: "STANDARD",
          trackedCategoryId: null,
          categoryTaxAmount: 0,
          product: { name: "a", unitsPerBox: 0, trackedCategoryId: null },
        },
        {
          id: "oi-b",
          productId: "p-b",
          qty: 1,
          invoicedQty: 0,
          unitPrice: 10,
          subtotal: 10,
          priceType: "STANDARD",
          trackedCategoryId: null,
          categoryTaxAmount: 0,
          product: { name: "b", unitsPerBox: 0, trackedCategoryId: null },
        },
      ],
    });
  };

  const expectNothingWritten = () => {
    expect(prisma.invoice.create).not.toHaveBeenCalled();
    expect(prisma.invoice.update).not.toHaveBeenCalled();
    expect(prisma.orderItem.updateMany).not.toHaveBeenCalled();
    expect(prisma.auditLog.create).not.toHaveBeenCalled();
    expect(numberSpy).not.toHaveBeenCalled();
    expect(sendSpy).not.toHaveBeenCalled();
  };

  describe("createInvoiceFromOrder", () => {
    it("a banned product on a DRAFT order is refused with the standard 409 and writes nothing", async () => {
      setup("DRAFT", true);
      const err: any = await service.createInvoiceFromOrder("ord-1").catch((e) => e);
      expect(err).toBeInstanceOf(ConflictException);
      expect(err.getResponse().code).toBe(API_ERROR_CODES.SELLING_RESTRICTED);
      expect(restrictions().assertLinesSellable).toHaveBeenCalledWith(
        expect.objectContaining({
          tenantId: "test-tenant",
          customerId: "cust-1",
          channel: "STAFF",
          lines: [{ productId: "p-a" }, { productId: "p-b" }],
        }),
      );
      expectNothingWritten();
    });

    it("the depositCollectAtOrder (SENT at placement) path is gated before anything is created", async () => {
      setup("DRAFT", true, true);
      await expect(service.createInvoiceFromOrder("ord-1")).rejects.toBeInstanceOf(
        ConflictException,
      );
      expectNothingWritten();
    });

    it("control: an allowed product on a DRAFT order still creates the invoice", async () => {
      setup("DRAFT", false);
      const out = (await service.createInvoiceFromOrder("ord-1")) as any[];
      expect(out).toHaveLength(1);
      expect(restrictions().assertLinesSellable).toHaveBeenCalledTimes(1);
      expect(prisma.invoice.create).toHaveBeenCalledTimes(1);
    });

    it("control: a deposit-mirror DRAFT with an allowed product is still SENT", async () => {
      setup("DRAFT", false, true);
      await service.createInvoiceFromOrder("ord-1");
      expect(sendSpy).toHaveBeenCalledTimes(1);
    });

    it("W-2627: keepDraft (a saved invoice-first draft) is not sent, and keeps its deposit", async () => {
      setup("DRAFT", false, true);
      const out = (await service.createInvoiceFromOrder("ord-1", undefined, {
        keepDraft: true,
      } as any)) as any[];
      expect(sendSpy).not.toHaveBeenCalled();
      expect(out[0]).toMatchObject({ id: "inv-1", depositPercent: 50 });
    });

    it("control: a non-DRAFT order with the banned product is flagged, never refused", async () => {
      setup("PENDING", true);
      const out = (await service.createInvoiceFromOrder("ord-1")) as any[];
      expect(out).toHaveLength(1);
      expect(restrictions().assertLinesSellable).not.toHaveBeenCalled();
      expect(out[0].restrictedLines).toHaveLength(1);
    });
  });

  describe("createPartialFromOrder", () => {
    const dto = { items: [{ orderItemId: "oi-a", qty: 1 }] } as any;
    const partialSetup = setup;

    it("a banned product on a DRAFT order is refused with the standard 409 and writes nothing", async () => {
      partialSetup("DRAFT", true);
      const err: any = await service.createPartialFromOrder("ord-1", dto).catch((e) => e);
      expect(err).toBeInstanceOf(ConflictException);
      expect(err.getResponse().code).toBe(API_ERROR_CODES.SELLING_RESTRICTED);
      expect(restrictions().assertLinesSellable).toHaveBeenCalledWith(
        expect.objectContaining({
          customerId: "cust-1",
          channel: "STAFF",
          lines: [{ productId: "p-a" }],
        }),
      );
      expectNothingWritten();
    });

    it("the send:true path is gated too", async () => {
      partialSetup("DRAFT", true);
      await expect(
        service.createPartialFromOrder("ord-1", { ...dto, send: true }),
      ).rejects.toBeInstanceOf(ConflictException);
      expectNothingWritten();
    });

    it("control: an allowed product on a DRAFT order still creates the partial", async () => {
      partialSetup("DRAFT", false);
      await service.createPartialFromOrder("ord-1", dto);
      expect(prisma.invoice.create).toHaveBeenCalledTimes(1);
    });

    it("control: a non-DRAFT order with the banned product is not refused", async () => {
      partialSetup("PENDING", true);
      await service.createPartialFromOrder("ord-1", dto);
      expect(restrictions().assertLinesSellable).not.toHaveBeenCalled();
      expect(prisma.invoice.create).toHaveBeenCalledTimes(1);
    });
  });
  // F2b: the pre-check runs outside the transaction; the DRAFT can be edited before the write. The
  // transaction re-reads the billed lines under the Order row lock and COMPARES their product set with the
  // one the pre-check judged, BEFORE the invoice row exists. A changed set is a retryable 409 (the retry re-runs
  // the pre-check); the engine is never called inside the transaction (it opens its own connection: REG-B100-C).
  // (The office path reserves its number before the transaction opens, by design (pool starvation,
  // fix-round-2.md D1), so that 409 burns the reserved number: a series gap, never an invoice.)
  describe("F2b: a DRAFT that changed after the pre-check is a retryable 409 inside the transaction", () => {
    const dto = { items: [{ orderItemId: "oi-a", qty: 1 }] } as any;
    /** the in-tx read: what the order's lines are NOW */
    const inTx = (status: string, lines: Array<{ id: string; productId: string }>) => {
      prisma.order.findFirst.mockResolvedValue({ status });
      prisma.orderItem.findMany.mockResolvedValue(lines);
    };
    const banPBanned = () =>
      restrictions().assertLinesSellable.mockImplementation(
        async (p: { lines: Array<{ productId: string }> }) => {
          if (p.lines.some((l) => l.productId === "p-banned")) throw refusal();
        },
      );

    it("split: a product swapped in after the pre-check is a 409, no engine call in the tx, no invoice, no line bump", async () => {
      setup("DRAFT", false);
      banPBanned();
      inTx("DRAFT", [
        { id: "oi-a", productId: "p-banned" },
        { id: "oi-b", productId: "p-b" },
      ]);

      const err: any = await service.createInvoiceFromOrder("ord-1").catch((e) => e);

      expect(err).toBeInstanceOf(ConflictException);
      expect(err.getResponse().code).toBe(API_ERROR_CODES.ORDER_CHANGED_DURING_EDIT);
      expect(restrictions().assertLinesSellable).toHaveBeenCalledTimes(1); // the pre-check only
      expect(prisma.invoice.create).not.toHaveBeenCalled();
      expect(prisma.orderItem.updateMany).not.toHaveBeenCalled();
      expect(prisma.auditLog.create).not.toHaveBeenCalled();
      expect(sendSpy).not.toHaveBeenCalled();
    });

    it("partial: the same race is a 409 in the tx and writes no invoice", async () => {
      setup("DRAFT", false);
      banPBanned();
      inTx("DRAFT", [{ id: "oi-a", productId: "p-banned" }]);

      const err: any = await service.createPartialFromOrder("ord-1", dto).catch((e) => e);

      expect(err.getResponse().code).toBe(API_ERROR_CODES.ORDER_CHANGED_DURING_EDIT);
      expect(restrictions().assertLinesSellable).toHaveBeenCalledTimes(1);
      expect(prisma.invoice.create).not.toHaveBeenCalled();
      expect(prisma.orderItem.updateMany).not.toHaveBeenCalled();
    });

    it("the in-tx order read is scoped to the passed tenant", async () => {
      setup("DRAFT", false);
      inTx("DRAFT", [
        { id: "oi-a", productId: "p-a" },
        { id: "oi-b", productId: "p-b" },
      ]);
      jest.spyOn(prisma, "getTenantId").mockReturnValue("t-1" as never);
      await service.createInvoiceFromOrder("ord-1");
      expect(prisma.order.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ id: "ord-1", tenantId: "t-1" }),
        }),
      );
    });

    it("control: an unchanged product set is not judged a second time", async () => {
      setup("DRAFT", false);
      inTx("DRAFT", [
        { id: "oi-a", productId: "p-a" },
        { id: "oi-b", productId: "p-b" },
      ]);

      await service.createInvoiceFromOrder("ord-1");

      expect(restrictions().assertLinesSellable).toHaveBeenCalledTimes(1);
      expect(prisma.invoice.create).toHaveBeenCalledTimes(1);
    });

    it("control: a DRAFT promoted meanwhile (judged by its promotion) is not re-judged here", async () => {
      setup("DRAFT", false);
      banPBanned();
      inTx("PENDING", [{ id: "oi-a", productId: "p-banned" }]);

      await service.createPartialFromOrder("ord-1", dto);

      expect(restrictions().assertLinesSellable).toHaveBeenCalledTimes(1);
      expect(prisma.invoice.create).toHaveBeenCalledTimes(1);
    });

    it("a billed line deleted since the pre-check is a retryable 409 and writes nothing", async () => {
      setup("DRAFT", false);
      inTx("DRAFT", []); // oi-a is gone

      await expect(service.createPartialFromOrder("ord-1", dto)).rejects.toMatchObject({
        response: { code: API_ERROR_CODES.ORDER_CHANGED_DURING_EDIT },
      });
      expect(prisma.invoice.create).not.toHaveBeenCalled();
    });
  });

  // F2 judges like promotion: each billed line at the STRICTER of the acting STAFF channel and its author's channel,
  // so a buyer-authored DRAFT billed (a deposit mirror goes SENT) cannot slip a portal-only ban through.
  describe("author channel (judged like promotion)", () => {
    // No clock: a legacy row dated far in the future and a recorded row at the epoch read by the column alone.
    const RECORDED = { sourceRecorded: true, createdAt: new Date(0) };
    const LEGACY = { sourceRecorded: false, createdAt: new Date("2999-01-01T00:00:00.000Z") };
    /** A product refused on the buyer portal only (a portal-only limit). */
    const portalOnlyBan = () =>
      restrictions().assertLinesSellable.mockImplementation(async (p: { channel: string }) => {
        if (p.channel === "BUYER_PORTAL") throw refusal();
      });
    const asOrder = async (source: string, row: typeof RECORDED) => {
      setup("DRAFT", false, true);
      const cur = await prisma.order.findUnique({} as any);
      prisma.order.findUnique.mockResolvedValue({ ...cur, source, ...row });
      portalOnlyBan();
    };

    it("a buyer-authored DRAFT (source APP, sourceRecorded) billed with a deposit is refused on the BUYER channel", async () => {
      await asOrder("APP", RECORDED);
      const err: any = await service.createInvoiceFromOrder("ord-1").catch((e) => e);
      expect(err).toBeInstanceOf(ConflictException);
      expect(restrictions().assertLinesSellable).toHaveBeenCalledWith(
        expect.objectContaining({ channel: "BUYER_PORTAL" }),
      );
      expectNothingWritten();
    });

    it("control: a staff-authored DRAFT (source PHONE) is judged on STAFF only and bills", async () => {
      await asOrder("PHONE", RECORDED);
      await service.createInvoiceFromOrder("ord-1");
      expect(restrictions().assertLinesSellable).toHaveBeenCalledTimes(1);
      expect(restrictions().assertLinesSellable).toHaveBeenCalledWith(
        expect.objectContaining({ channel: "STAFF" }),
      );
      expect(prisma.invoice.create).toHaveBeenCalledTimes(1);
    });

    it("control: a LEGACY order (sourceRecorded=false, source APP) is STAFF-authored and bills", async () => {
      await asOrder("APP", LEGACY);
      await service.createInvoiceFromOrder("ord-1");
      expect(restrictions().assertLinesSellable).toHaveBeenCalledWith(
        expect.objectContaining({ channel: "STAFF" }),
      );
      expect(prisma.invoice.create).toHaveBeenCalledTimes(1);
    });
  });
});
