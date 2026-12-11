/**
 * Unit tests for PaymentRequestsService.
 *
 * Covers the oldest-first allocation math (ordering, capping, the partial
 * tail invoice, excess, exclusion of settled invoices); the PENDING ->
 * SETTLING -> SETTLED card settlement lifecycle including the mandatory
 * crash-path guarantee (recordStandalonePayment called exactly once across a
 * redelivery that lands after the money was written but before the final
 * flip — invariant 7); the amount-truth rule and ACH/CREDIT_CARD +
 * settledAt mapping (invariant 9); the anti-spoof account check (invariant
 * 2); checkout.session.expired handling (invariant 10); cancelOwn's
 * money-free cancel-after-charge guard (invariants 5/6); the approve()/
 * reject() tenant-scoping guards; the open-request unique-violation catch
 * (invariant 8); and fromInvoiceId / status-query validation.
 *
 * All collaborators are mocked at the module boundary via the standard
 * createMockPrisma() helper, plus stub InvoicesService / StripeConnectService
 * / the PAYMENT_PROVIDER port / TenantContextService / RouteFlowGateway.
 * createMockPrisma predates BuyerPaymentRequest, so — mirroring the
 * graftInvoiceScan pattern used elsewhere in this codebase (see
 * vendor-bills.service.spec.ts) — the model is grafted onto both the
 * top-level mock and the object forTenant() hands back, so a direct call and
 * a tenant-scoped call see the same jest mocks.
 */

import { Test, TestingModule } from "@nestjs/testing";
import { BadRequestException, ConflictException } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { plainToInstance } from "class-transformer";
import { validate } from "class-validator";
import { ConnectChargeReviewService } from "./connect-charge-review.service";
import { PaymentRequestsService } from "./payment-requests.service";
import { PAYMENT_PROVIDER } from "./provider/payment-provider.interface";
import { ListPaymentRequestsDto } from "./payment-requests.controller";
import { PrismaService } from "../prisma/prisma.service";
import { InvoicesService } from "../invoices/invoices.service";
import { StripeConnectService } from "../stripe-connect/stripe-connect.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { RouteFlowGateway } from "../gateways/routeflow.gateway";
import { createMockPrisma } from "../testing/prisma-mock";
import { BUYER_CARD_RECORDER } from "../invoices/payment-row-writer";

function graftBuyerPaymentRequest(prisma: ReturnType<typeof createMockPrisma>) {
  const model = {
    findUnique: jest.fn().mockResolvedValue(null),
    findFirst: jest.fn().mockResolvedValue(null),
    findMany: jest.fn().mockResolvedValue([]),
    create: jest.fn().mockResolvedValue({}),
    update: jest.fn().mockResolvedValue({}),
    updateMany: jest.fn().mockResolvedValue({ count: 0 }),
  };
  (prisma as any).buyerPaymentRequest = model;
  (prisma.forTenant() as any).buyerPaymentRequest = model;
  return model;
}

/** A minimal open-invoice row shaped the way openInvoices() expects it. */
function invoiceRow(opts: {
  id: string;
  invoiceNumber: string;
  issueDate: Date;
  total: number;
  paid?: number;
}) {
  return {
    id: opts.id,
    invoiceNumber: opts.invoiceNumber,
    issueDate: opts.issueDate,
    total: opts.total,
    payments: opts.paid ? [{ amount: opts.paid, status: "PAID" }] : [],
  };
}

/** A normalized payment_intent.succeeded event, shaped per the WP1 port. */
function piSucceededEvent(overrides: Record<string, any> = {}) {
  return {
    type: "payment_intent.succeeded",
    eventId: "evt_1",
    accountRef: "acct_1",
    created: new Date("2026-08-21T12:00:00Z"),
    paymentIntentId: "pi_123",
    amountDollars: 40,
    currency: "usd",
    methodKind: "card",
    metadata: { tenantId: "tenant-1", buyerPaymentRequestId: "req-1" },
    ...overrides,
  };
}

/** A normalized checkout.session.expired event. */
function sessionExpiredEvent(overrides: Record<string, any> = {}) {
  return {
    type: "checkout.session.expired",
    eventId: "evt_2",
    accountRef: "acct_1",
    created: new Date("2026-08-21T12:00:00Z"),
    sessionId: "cs_test_1",
    metadata: { tenantId: "tenant-1", buyerPaymentRequestId: "req-1" },
    ...overrides,
  };
}

describe("PaymentRequestsService", () => {
  let service: PaymentRequestsService;
  let prisma: ReturnType<typeof createMockPrisma>;
  let buyerPaymentRequest: ReturnType<typeof graftBuyerPaymentRequest>;

  const mockInvoices = {
    recordStandalonePayment: jest.fn(),
  };
  const mockConnect = {
    chargeableAccount: jest.fn(),
    getStatus: jest.fn(),
    lastKnownAccount: jest.fn(),
    assertEventAccount: jest.fn(),
  };
  const mockProvider = {
    createHostedCheckout: jest.fn(),
    readCheckout: jest.fn(),
    expireCheckout: jest.fn(),
    verifyEvent: jest.fn(),
  };
  const mockTenantContext = {
    get: jest.fn(),
    getOrNull: jest.fn(),
    run: jest.fn(),
    isSuperAdmin: jest.fn(),
  };
  const mockGateway = {
    emitBuyerPaymentRequest: jest.fn(),
  };
  // Row 498 / SA-837b: the duplicate-suspect breadcrumb + operator notification of Stripe-captured money.
  const mockReview = { flagDuplicateSuspect: jest.fn() };

  beforeEach(async () => {
    prisma = createMockPrisma();
    buyerPaymentRequest = graftBuyerPaymentRequest(prisma);
    // W-1464 PR-B: a business that is not PRODUCTION never reaches Stripe; every case below is a PRODUCTION one
    prisma.tenant.findUnique.mockResolvedValue({ name: null, class: "PRODUCTION" });

    mockInvoices.recordStandalonePayment.mockReset();
    mockConnect.chargeableAccount.mockReset();
    mockConnect.getStatus.mockReset();
    mockConnect.lastKnownAccount.mockReset();
    mockConnect.assertEventAccount.mockReset().mockResolvedValue(true);
    mockProvider.createHostedCheckout.mockReset();
    mockProvider.readCheckout.mockReset();
    mockProvider.expireCheckout.mockReset();
    mockProvider.verifyEvent.mockReset();
    mockGateway.emitBuyerPaymentRequest.mockReset();
    mockReview.flagDuplicateSuspect.mockReset().mockResolvedValue(undefined);
    mockTenantContext.get.mockReset().mockReturnValue("tenant-1");
    mockTenantContext.getOrNull.mockReset().mockReturnValue("tenant-1");
    mockTenantContext.run
      .mockReset()
      .mockImplementation((_tenantId: string, fn: () => any) => fn());
    mockTenantContext.isSuperAdmin.mockReset().mockReturnValue(false);

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PaymentRequestsService,
        { provide: PrismaService, useValue: prisma },
        { provide: InvoicesService, useValue: mockInvoices },
        { provide: StripeConnectService, useValue: mockConnect },
        { provide: PAYMENT_PROVIDER, useValue: mockProvider },
        { provide: TenantContextService, useValue: mockTenantContext },
        { provide: RouteFlowGateway, useValue: mockGateway },
        { provide: ConnectChargeReviewService, useValue: mockReview },
      ],
    }).compile();

    service = module.get<PaymentRequestsService>(PaymentRequestsService);
  });

  // ─── buildAllocation ─────────────────────────────────────────────

  describe("buildAllocation", () => {
    it("orders oldest-first, caps each invoice at its balance due, and partially covers the last invoice reached", async () => {
      const older = invoiceRow({
        id: "inv-old",
        invoiceNumber: "INV-0001",
        issueDate: new Date("2026-01-01"),
        total: 50,
      });
      const middle = invoiceRow({
        id: "inv-mid",
        invoiceNumber: "INV-0002",
        issueDate: new Date("2026-01-05"),
        total: 30,
      });
      const partial = invoiceRow({
        id: "inv-new",
        invoiceNumber: "INV-0003",
        issueDate: new Date("2026-01-10"),
        total: 40,
      });
      const untouched = invoiceRow({
        id: "inv-untouched",
        invoiceNumber: "INV-0004",
        issueDate: new Date("2026-01-15"),
        total: 20,
      });
      prisma.invoice.findMany.mockResolvedValue([older, middle, partial, untouched]);

      const result = await service.buildAllocation("cust-1", 100, null);

      expect(prisma.invoice.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ customerId: "cust-1" }),
          orderBy: [{ issueDate: "asc" }, { createdAt: "asc" }, { invoiceNumber: "asc" }],
        }),
      );

      // Applied in the order the (mocked, already oldest-first) query returned them.
      expect(result.lines.map((l) => ({ invoiceId: l.invoiceId, applied: l.applied }))).toEqual([
        { invoiceId: "inv-old", applied: 50 },
        { invoiceId: "inv-mid", applied: 30 },
        { invoiceId: "inv-new", applied: 20 },
        { invoiceId: "inv-untouched", applied: 0 },
      ]);
      expect(result.allocations).toEqual([
        { invoiceId: "inv-old", amount: 50 },
        { invoiceId: "inv-mid", amount: 30 },
        { invoiceId: "inv-new", amount: 20 },
      ]);
      expect(result.excess).toBe(0);

      // The last invoice the amount reached is only partially covered, and the
      // allocation stops there — the invoice after it is untouched.
      const lastReached = result.lines.find((l) => l.invoiceId === "inv-new")!;
      expect(lastReached.applied).toBeLessThan(lastReached.balanceDue);
      const neverReached = result.lines.find((l) => l.invoiceId === "inv-untouched")!;
      expect(neverReached.applied).toBe(0);
    });

    it("returns excess equal to the remainder and allocates every open invoice in full when the amount exceeds the balance", async () => {
      const a = invoiceRow({
        id: "inv-a",
        invoiceNumber: "INV-0001",
        issueDate: new Date("2026-01-01"),
        total: 50,
      });
      const b = invoiceRow({
        id: "inv-b",
        invoiceNumber: "INV-0002",
        issueDate: new Date("2026-01-02"),
        total: 30,
      });
      prisma.invoice.findMany.mockResolvedValue([a, b]);

      const result = await service.buildAllocation("cust-1", 100, null);

      expect(result.allocations).toEqual([
        { invoiceId: "inv-a", amount: 50 },
        { invoiceId: "inv-b", amount: 30 },
      ]);
      expect(result.lines.every((l) => l.applied === l.balanceDue)).toBe(true);
      expect(result.excess).toBe(20);
    });

    it("excludes invoices with no balance left from the allocation", async () => {
      const settled = invoiceRow({
        id: "inv-settled",
        invoiceNumber: "INV-0001",
        issueDate: new Date("2026-01-01"),
        total: 100,
        paid: 100,
      });
      const open = invoiceRow({
        id: "inv-open",
        invoiceNumber: "INV-0002",
        issueDate: new Date("2026-01-02"),
        total: 40,
      });
      prisma.invoice.findMany.mockResolvedValue([settled, open]);

      const result = await service.buildAllocation("cust-1", 40, null);

      expect(result.lines.map((l) => l.invoiceId)).toEqual(["inv-open"]);
      expect(result.allocations).toEqual([{ invoiceId: "inv-open", amount: 40 }]);
      expect(result.excess).toBe(0);
    });

    // F03 (T-B11s / R1 / REG-B11): the balances this allocation spreads money
    // across must come from CONFIRMED (PAID) payments only. Under the old
    // `not: VOID` basis an unconfirmed DRAFT payment zeroed the invoice's
    // balanceDue, dropped it from the allocation, and pushed the buyer's real
    // card payment into on-account credit instead of onto the invoice — while
    // every other read still (correctly) showed the money owed.
    it("ignores DRAFT (unconfirmed) payments when computing the balances it allocates against (REG-B11)", async () => {
      const drafted = {
        id: "inv-draft",
        invoiceNumber: "INV-0001",
        issueDate: new Date("2026-01-01"),
        total: 500,
        payments: [{ amount: 500, status: "DRAFT" }],
      };
      prisma.invoice.findMany.mockResolvedValue([drafted]);

      const result = await service.buildAllocation("cust-1", 500, null);

      expect(prisma.invoice.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          include: { payments: { where: { status: "PAID" } } },
        }),
      );
      expect(result.lines).toEqual([
        expect.objectContaining({ invoiceId: "inv-draft", balanceDue: 500, applied: 500 }),
      ]);
      expect(result.allocations).toEqual([{ invoiceId: "inv-draft", amount: 500 }]);
      expect(result.excess).toBe(0);
    });
  });

  // ─── B100/F16b pin P6 ───────────────────────────────────────────────────────
  // GREEN invariant pin (outside the red gate — see bug-test-plan.md "Pins"): routing
  // invoice numbering through NumberingService must not disturb how open invoices are
  // ordered for oldest-first allocation. Asserted on the argument openInvoices passes
  // (payment-requests.service.ts:106), never on the source text of the file (L-087).
  describe("B100/F16b pin P6 — openInvoices allocation order is unaffected", () => {
    it("still reads open invoices ordered [issueDate asc, createdAt asc, invoiceNumber asc]", async () => {
      prisma.invoice.findMany.mockResolvedValue([]);

      await service.buildAllocation("cust-1", 100, null);

      expect(prisma.invoice.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          orderBy: [{ issueDate: "asc" }, { createdAt: "asc" }, { invoiceNumber: "asc" }],
        }),
      );
    });
  });

  // ─── paymentContext (invariant 13) ──────────────────────────────────────────

  describe("paymentContext", () => {
    it("surfaces the most recent EXPIRED request when nothing is open, so the panel can offer 'start again'", async () => {
      prisma.invoice.findMany.mockResolvedValue([]);
      mockConnect.chargeableAccount.mockResolvedValue("acct_1");
      buyerPaymentRequest.findMany.mockResolvedValue([]); // nothing PENDING/SETTLING
      buyerPaymentRequest.findFirst.mockResolvedValue({
        id: "req-expired",
        kind: "CARD",
        status: "EXPIRED",
        amount: 40,
        createdAt: new Date(Date.now() - 25 * 60 * 60 * 1000),
        updatedAt: new Date(Date.now() - 60 * 60 * 1000), // expired an hour ago
      });

      const context = await service.paymentContext("tenant-1", "cust-1");

      expect(context.pendingRequests).toHaveLength(1);
      expect(context.pendingRequests[0]).toMatchObject({ id: "req-expired", status: "EXPIRED" });
    });

    it("withholds an EXPIRED request that lapsed long ago, so a months-old abandoned Checkout stops hiding the amount form", async () => {
      prisma.invoice.findMany.mockResolvedValue([]);
      mockConnect.chargeableAccount.mockResolvedValue("acct_1");
      buyerPaymentRequest.findMany.mockResolvedValue([]);
      buyerPaymentRequest.findFirst.mockResolvedValue({
        id: "req-expired-old",
        kind: "CARD",
        status: "EXPIRED",
        amount: 40,
        createdAt: new Date(Date.now() - 40 * 24 * 60 * 60 * 1000),
        updatedAt: new Date(Date.now() - 39 * 24 * 60 * 60 * 1000),
      });

      const context = await service.paymentContext("tenant-1", "cust-1");

      expect(context.pendingRequests).toHaveLength(0);
    });

    it("does not surface an EXPIRED request once something newer happened", async () => {
      prisma.invoice.findMany.mockResolvedValue([]);
      mockConnect.chargeableAccount.mockResolvedValue("acct_1");
      buyerPaymentRequest.findMany.mockResolvedValue([]);
      buyerPaymentRequest.findFirst.mockResolvedValue({
        id: "req-settled",
        kind: "CARD",
        status: "SETTLED",
        amount: 40,
        createdAt: new Date("2026-08-21"),
      });

      const context = await service.paymentContext("tenant-1", "cust-1");

      expect(context.pendingRequests).toHaveLength(0);
    });
  });

  // ─── settleByPaymentIntent (invariants 1, 2, 5, 7, 9) ───────────────────────

  describe("settleByPaymentIntent", () => {
    const baseRequest = {
      id: "req-1",
      tenantId: "tenant-1",
      customerId: "cust-1",
      amount: 40,
      stripeSessionId: "cs_test_123",
    };

    it("records money exactly once across a crash-path redelivery (record succeeds, the final flip never lands, then Stripe redelivers)", async () => {
      const evt = piSucceededEvent();
      // First delivery: the row is still PENDING.
      buyerPaymentRequest.findFirst
        .mockResolvedValueOnce({ ...baseRequest, status: "PENDING" })
        // Second delivery (redelivery after the crash): still SETTLING.
        .mockResolvedValueOnce({ ...baseRequest, status: "SETTLING" });
      buyerPaymentRequest.updateMany.mockResolvedValue({ count: 1 });
      prisma.invoice.findMany.mockResolvedValue([
        invoiceRow({
          id: "inv-1",
          invoiceNumber: "INV-0001",
          issueDate: new Date("2026-01-01"),
          total: 40,
        }),
      ]);
      mockInvoices.recordStandalonePayment.mockResolvedValue({ paymentGroupId: "pg-1", excess: 0 });
      // The redelivery finds the money already on the ledger and completes the flip.
      prisma.invoicePayment.findFirst.mockResolvedValue({ paymentGroupId: "pg-1" });

      const first = await service.settleByPaymentIntent(evt as any);
      const second = await service.settleByPaymentIntent(evt as any);

      expect(first).toEqual({ handled: true });
      expect(second).toEqual({ handled: true });
      expect(mockInvoices.recordStandalonePayment).toHaveBeenCalledTimes(1);
      expect(prisma.invoicePayment.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: { reference: "pi_123" } }),
      );
    });

    it("records the money anyway, with a CRITICAL log, when the payment intent succeeds for a request that was already CANCELLED", async () => {
      const errorSpy = jest
        .spyOn((service as any).logger, "error")
        .mockImplementation(() => undefined);
      const evt = piSucceededEvent();
      buyerPaymentRequest.findFirst.mockResolvedValue({ ...baseRequest, status: "CANCELLED" });
      buyerPaymentRequest.updateMany.mockResolvedValue({ count: 1 });
      prisma.invoice.findMany.mockResolvedValue([
        invoiceRow({
          id: "inv-1",
          invoiceNumber: "INV-0001",
          issueDate: new Date("2026-01-01"),
          total: 40,
        }),
      ]);
      mockInvoices.recordStandalonePayment.mockResolvedValue({ paymentGroupId: "pg-1", excess: 0 });

      const result = await service.settleByPaymentIntent(evt as any);

      expect(result).toEqual({ handled: true });
      expect(mockInvoices.recordStandalonePayment).toHaveBeenCalledTimes(1);
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining("payment arrived for non-pending request"),
      );
      expect(buyerPaymentRequest.updateMany).toHaveBeenLastCalledWith(
        expect.objectContaining({
          where: { id: "req-1", status: "SETTLING" },
          data: expect.objectContaining({
            status: "SETTLED",
            outcome: expect.stringContaining("CANCELLED"),
          }),
        }),
      );
    });

    it("still records the money when claiming a CANCELLED row into SETTLING collides with the buyer's replacement request", async () => {
      // The partial unique index covers PENDING/SETTLING only, so the buyer is
      // free to open a replacement request after the cancel — pulling the old
      // row back into SETTLING then raises P2002. A 500 here would strand a
      // real charge with no InvoicePayment behind it (invariant 7).
      jest.spyOn((service as any).logger, "error").mockImplementation(() => undefined);
      buyerPaymentRequest.findFirst.mockResolvedValue({ ...baseRequest, status: "CANCELLED" });
      buyerPaymentRequest.updateMany.mockResolvedValue({ count: 1 }).mockRejectedValueOnce(
        new Prisma.PrismaClientKnownRequestError("Unique constraint failed", {
          code: "P2002",
          clientVersion: "7.8.0",
        }),
      );
      prisma.invoice.findMany.mockResolvedValue([
        invoiceRow({
          id: "inv-1",
          invoiceNumber: "INV-0001",
          issueDate: new Date("2026-01-01"),
          total: 40,
        }),
      ]);
      mockInvoices.recordStandalonePayment.mockResolvedValue({ paymentGroupId: "pg-1", excess: 0 });

      const result = await service.settleByPaymentIntent(piSucceededEvent() as any);

      expect(result).toEqual({ handled: true });
      expect(mockInvoices.recordStandalonePayment).toHaveBeenCalledTimes(1);
      // The row never occupies the open-request slot: it flips straight out of
      // CANCELLED into SETTLED, carrying the anomaly note.
      expect(buyerPaymentRequest.updateMany).toHaveBeenLastCalledWith(
        expect.objectContaining({
          where: { id: "req-1", status: "CANCELLED" },
          data: expect.objectContaining({
            status: "SETTLED",
            outcome: expect.stringContaining("CANCELLED"),
          }),
        }),
      );
    });

    it("never re-records when a redelivery lands on a terminal row whose money is already on the ledger", async () => {
      // The in-place settle writes money while the row stays CANCELLED — it
      // never occupies SETTLING, so nothing on the row marks the money as in
      // flight. If the first delivery died after recording but before the flip,
      // by the time Stripe redelivers the buyer's replacement request may have
      // freed the open-request slot, so the claim would now SUCCEED and record a
      // second payment for the same PI. The ledger probe runs before the claim
      // precisely to stop that.
      jest.spyOn((service as any).logger, "error").mockImplementation(() => undefined);
      buyerPaymentRequest.findFirst.mockResolvedValue({ ...baseRequest, status: "CANCELLED" });
      buyerPaymentRequest.updateMany.mockResolvedValue({ count: 1 });
      prisma.invoicePayment.findFirst.mockResolvedValue({ paymentGroupId: "pg-1" });

      const result = await service.settleByPaymentIntent(piSucceededEvent() as any);

      expect(result).toEqual({ handled: true });
      expect(mockInvoices.recordStandalonePayment).not.toHaveBeenCalled();
      expect(buyerPaymentRequest.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: "req-1", status: "CANCELLED" },
          data: expect.objectContaining({
            status: "SETTLED",
            paymentGroupId: "pg-1",
            outcome: expect.stringContaining("CANCELLED"),
          }),
        }),
      );
    });

    it("treats an AdvancePayment-only settlement as already recorded on redelivery", async () => {
      // recordStandalonePayment writes zero InvoicePayment rows when nothing is
      // left to allocate against — the whole amount becomes on-account credit.
      // An InvoicePayment-only probe would re-record and mint a duplicate.
      buyerPaymentRequest.findFirst.mockResolvedValue({ ...baseRequest, status: "SETTLING" });
      buyerPaymentRequest.updateMany.mockResolvedValue({ count: 1 });
      prisma.invoicePayment.findFirst.mockResolvedValue(null);
      prisma.advancePayment.findFirst.mockResolvedValue({ id: "adv-1" });

      const result = await service.settleByPaymentIntent(piSucceededEvent() as any);

      expect(result).toEqual({ handled: true });
      expect(mockInvoices.recordStandalonePayment).not.toHaveBeenCalled();
      expect(prisma.advancePayment.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: { reference: "pi_123" } }),
      );
      expect(buyerPaymentRequest.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: "req-1", status: "SETTLING" },
          data: expect.objectContaining({ status: "SETTLED" }),
        }),
      );
    });

    it("records the provider-reported amount, not the request's amount, on an amount mismatch", async () => {
      const errorSpy = jest
        .spyOn((service as any).logger, "error")
        .mockImplementation(() => undefined);
      const evt = piSucceededEvent({ amountDollars: 45 });
      buyerPaymentRequest.findFirst.mockResolvedValue({
        ...baseRequest,
        amount: 40,
        status: "PENDING",
      });
      buyerPaymentRequest.updateMany.mockResolvedValue({ count: 1 });
      prisma.invoice.findMany.mockResolvedValue([
        invoiceRow({
          id: "inv-1",
          invoiceNumber: "INV-0001",
          issueDate: new Date("2026-01-01"),
          total: 100,
        }),
      ]);
      mockInvoices.recordStandalonePayment.mockResolvedValue({ paymentGroupId: "pg-1", excess: 0 });

      await service.settleByPaymentIntent(evt as any);

      expect(mockInvoices.recordStandalonePayment).toHaveBeenCalledWith(
        expect.objectContaining({ totalAmount: 45 }),
        {
          source: "STRIPE_SETTLE", // SA-1124 PR-1b: money that already moved at the processor
          allocationCheck: "WITHIN_BALANCE",
          onDisplaced: expect.any(Function),
          by: BUYER_CARD_RECORDER,
          capturedExternally: expect.objectContaining({ source: "STRIPE" }),
        },
      );
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("amount mismatch"));
    });

    it("maps a us_bank_account payment to ACH with settledAt at the event's time", async () => {
      buyerPaymentRequest.findFirst.mockResolvedValue({ ...baseRequest, status: "PENDING" });
      buyerPaymentRequest.updateMany.mockResolvedValue({ count: 1 });
      prisma.invoice.findMany.mockResolvedValue([
        invoiceRow({
          id: "inv-1",
          invoiceNumber: "INV-0001",
          issueDate: new Date("2026-01-01"),
          total: 40,
        }),
      ]);
      mockInvoices.recordStandalonePayment.mockResolvedValue({ paymentGroupId: "pg-1", excess: 0 });

      const achEvent = piSucceededEvent({ methodKind: "us_bank_account" });
      await service.settleByPaymentIntent(achEvent as any);

      expect(mockInvoices.recordStandalonePayment).toHaveBeenLastCalledWith(
        expect.objectContaining({ method: "ACH", settledAt: "2026-08-21T12:00:00.000Z" }),
        {
          source: "STRIPE_SETTLE", // SA-1124 PR-1b: money that already moved at the processor
          allocationCheck: "WITHIN_BALANCE",
          onDisplaced: expect.any(Function),
          by: BUYER_CARD_RECORDER,
          capturedExternally: expect.objectContaining({ source: "STRIPE" }),
        },
      );
    });

    it("maps a card payment to CREDIT_CARD with settledAt null (cash-basis falls back to paidAt)", async () => {
      buyerPaymentRequest.findFirst.mockResolvedValue({ ...baseRequest, status: "PENDING" });
      buyerPaymentRequest.updateMany.mockResolvedValue({ count: 1 });
      prisma.invoice.findMany.mockResolvedValue([
        invoiceRow({
          id: "inv-1",
          invoiceNumber: "INV-0001",
          issueDate: new Date("2026-01-01"),
          total: 40,
        }),
      ]);
      mockInvoices.recordStandalonePayment.mockResolvedValue({ paymentGroupId: "pg-1", excess: 0 });

      const cardEvent = piSucceededEvent({ methodKind: "card" });
      await service.settleByPaymentIntent(cardEvent as any);

      expect(mockInvoices.recordStandalonePayment).toHaveBeenLastCalledWith(
        expect.objectContaining({ method: "CREDIT_CARD", settledAt: null }),
        {
          source: "STRIPE_SETTLE", // SA-1124 PR-1b: money that already moved at the processor
          allocationCheck: "WITHIN_BALANCE",
          onDisplaced: expect.any(Function),
          by: BUYER_CARD_RECORDER,
          capturedExternally: expect.objectContaining({ source: "STRIPE" }),
        },
      );
    });

    it("refuses to write anything when the event's account does not match the tenant's connected account", async () => {
      mockConnect.assertEventAccount.mockResolvedValue(false);

      const result = await service.settleByPaymentIntent(piSucceededEvent() as any);

      expect(result).toEqual({ handled: false });
      expect(buyerPaymentRequest.findFirst).not.toHaveBeenCalled();
      expect(mockInvoices.recordStandalonePayment).not.toHaveBeenCalled();
    });

    it("is a no-op replay once the request is already SETTLED", async () => {
      buyerPaymentRequest.findFirst.mockResolvedValue({ ...baseRequest, status: "SETTLED" });

      const result = await service.settleByPaymentIntent(piSucceededEvent() as any);

      expect(result).toEqual({ handled: true });
      expect(buyerPaymentRequest.updateMany).not.toHaveBeenCalled();
      expect(mockInvoices.recordStandalonePayment).not.toHaveBeenCalled();
    });

    it("does nothing when the event metadata is missing tenantId/buyerPaymentRequestId", async () => {
      const result = await service.settleByPaymentIntent(piSucceededEvent({ metadata: {} }) as any);

      expect(result).toEqual({ handled: false });
      expect(mockConnect.assertEventAccount).not.toHaveBeenCalled();
      expect(mockInvoices.recordStandalonePayment).not.toHaveBeenCalled();
    });

    describe("SA-837b: Stripe-captured money is recorded and flagged, never refused", () => {
      const pendingRequest = () => {
        buyerPaymentRequest.findFirst.mockResolvedValue({ ...baseRequest, status: "PENDING" });
        buyerPaymentRequest.updateMany.mockResolvedValue({ count: 1 });
        prisma.invoice.findMany.mockResolvedValue([
          invoiceRow({
            id: "inv-1",
            invoiceNumber: "INV-0001",
            issueDate: new Date("2026-01-01"),
            total: 40,
          }),
        ]);
      };

      it("passes the structural capture marker (source STRIPE + the payment intent id), never a client flag", async () => {
        pendingRequest();
        mockInvoices.recordStandalonePayment.mockResolvedValue({
          paymentGroupId: "pg-1",
          excess: 0,
        });
        await service.settleByPaymentIntent(piSucceededEvent() as any);
        const opts = mockInvoices.recordStandalonePayment.mock.calls[0][1];
        expect(opts.capturedExternally).toMatchObject({ source: "STRIPE", sourceRef: "pi_123" });
        expect(opts.refDedupe).toBeUndefined();
      });

      it("a duplicate-suspect capture is recorded (the request settles) and the operators are alerted once", async () => {
        pendingRequest();
        mockInvoices.recordStandalonePayment.mockImplementation(async (_dto: any, opts: any) => {
          opts.capturedExternally.suspects.push({
            paymentIds: ["pay-2"],
            invoiceId: "inv-1",
            duplicateOfPaymentId: "pay-1",
          });
          return { paymentGroupId: "pg-1", excess: 0 };
        });
        const result = await service.settleByPaymentIntent(piSucceededEvent() as any);
        expect(result).toEqual({ handled: true });
        expect(buyerPaymentRequest.updateMany).toHaveBeenCalledWith(
          expect.objectContaining({ data: expect.objectContaining({ status: "SETTLED" }) }),
        );
        expect(mockReview.flagDuplicateSuspect).toHaveBeenCalledTimes(1);
        expect(mockReview.flagDuplicateSuspect).toHaveBeenCalledWith(
          expect.objectContaining({
            tenantId: "tenant-1",
            paymentIntentId: "pi_123",
            invoiceId: "inv-1",
            duplicateOfPaymentId: "pay-1",
          }),
        );
      });

      it("a failing alert never fails the settlement (the audit row inside the payment transaction is the durable record)", async () => {
        pendingRequest();
        mockInvoices.recordStandalonePayment.mockImplementation(async (_dto: any, opts: any) => {
          opts.capturedExternally.suspects.push({
            paymentIds: ["pay-2"],
            invoiceId: "inv-1",
            duplicateOfPaymentId: "pay-1",
          });
          return { paymentGroupId: "pg-1", excess: 0 };
        });
        mockReview.flagDuplicateSuspect.mockRejectedValue(new Error("push down"));
        await expect(service.settleByPaymentIntent(piSucceededEvent() as any)).resolves.toEqual({
          handled: true,
        });
      });

      it("M1: the same payment intent already recorded (a crash between the record and the SETTLED flip) flips to SETTLED and returns success", async () => {
        pendingRequest();
        const already = Object.assign(new Error("already recorded"), {
          name: "PaymentAlreadyRecordedError",
          paymentGroupId: "pg-old",
        });
        mockInvoices.recordStandalonePayment.mockRejectedValue(already);
        await expect(service.settleByPaymentIntent(piSucceededEvent() as any)).resolves.toEqual({
          handled: true,
        });
        expect(buyerPaymentRequest.updateMany).toHaveBeenLastCalledWith(
          expect.objectContaining({
            data: expect.objectContaining({ status: "SETTLED", paymentGroupId: "pg-old" }),
          }),
        );
        expect(mockReview.flagDuplicateSuspect).not.toHaveBeenCalled();
      });
    });
  });

  // ─── expireBySession (invariant 10) ─────────────────────────────────────────

  describe("expireBySession", () => {
    it("flips a PENDING request to EXPIRED", async () => {
      buyerPaymentRequest.findUnique.mockResolvedValue({
        id: "req-1",
        tenantId: "tenant-1",
        status: "PENDING",
      });
      buyerPaymentRequest.updateMany.mockResolvedValue({ count: 1 });

      const result = await service.expireBySession(sessionExpiredEvent() as any);

      expect(result).toEqual({ handled: true });
      expect(buyerPaymentRequest.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: "req-1", status: "PENDING" },
          data: { status: "EXPIRED" },
        }),
      );
    });

    it("writes nothing on an account mismatch", async () => {
      buyerPaymentRequest.findUnique.mockResolvedValue({
        id: "req-1",
        tenantId: "tenant-1",
        status: "PENDING",
      });
      mockConnect.assertEventAccount.mockResolvedValue(false);

      const result = await service.expireBySession(sessionExpiredEvent() as any);

      expect(result).toEqual({ handled: false });
      expect(buyerPaymentRequest.updateMany).not.toHaveBeenCalled();
    });

    it("ignores an expired session with no matching request", async () => {
      buyerPaymentRequest.findUnique.mockResolvedValue(null);

      const result = await service.expireBySession(sessionExpiredEvent() as any);

      expect(result).toEqual({ handled: false });
    });
  });

  // ─── approve() / reject() guards ─────────────────────────────────────────────

  describe("approve", () => {
    const decidedBy = {
      id: "user-1",
      username: "operator",
      role: "OPERATOR",
      impersonatedBy: undefined,
    };

    it("refuses a CARD request — cash-only path", async () => {
      buyerPaymentRequest.findFirst.mockResolvedValue({
        id: "req-card",
        tenantId: "tenant-1",
        customerId: "cust-1",
        kind: "CARD",
        status: "PENDING",
        amount: 40,
      });

      await expect(service.approve("req-card", decidedBy)).rejects.toThrow(BadRequestException);
      await expect(service.approve("req-card", decidedBy)).rejects.toThrow(
        "Card payments settle from Stripe automatically.",
      );
      expect(buyerPaymentRequest.updateMany).not.toHaveBeenCalled();
      expect(mockInvoices.recordStandalonePayment).not.toHaveBeenCalled();
    });

    it("refuses a request that has already been decided, before any money is written", async () => {
      buyerPaymentRequest.findFirst.mockResolvedValue({
        id: "req-cash",
        tenantId: "tenant-1",
        customerId: "cust-1",
        kind: "CASH",
        status: "APPROVED",
        amount: 40,
      });

      await expect(service.approve("req-cash", decidedBy)).rejects.toThrow(BadRequestException);
      await expect(service.approve("req-cash", decidedBy)).rejects.toThrow(
        "Request already decided",
      );
      expect(mockInvoices.recordStandalonePayment).not.toHaveBeenCalled();
      expect(buyerPaymentRequest.updateMany).not.toHaveBeenCalled();
    });

    describe("SA-837b: the approving staff member may record a duplicate reference anyway", () => {
      const cash = {
        id: "req-cash",
        tenantId: "tenant-1",
        customerId: "cust-1",
        kind: "CASH",
        status: "PENDING",
        amount: 300,
        reference: "receipt 7",
        note: null,
      };

      it("threads the approving user's refDedupe (actor, role, recordAnyway) into recordStandalonePayment", async () => {
        buyerPaymentRequest.findFirst.mockResolvedValue(cash);
        prisma.invoice.findMany.mockResolvedValue([]);
        mockInvoices.recordStandalonePayment.mockResolvedValue({
          paymentGroupId: "pg-1",
          excess: 300,
        });
        const refDedupe = { actor: "user-1", role: "OPERATOR", recordAnyway: true };
        await (service as any).approve("req-cash", decidedBy, refDedupe);
        expect(mockInvoices.recordStandalonePayment.mock.calls[0][1].refDedupe).toEqual(refDedupe);
      });

      it("a duplicate refusal leaves the request PENDING and propagates the 409 body", async () => {
        buyerPaymentRequest.findFirst.mockResolvedValue(cash);
        prisma.invoice.findMany.mockResolvedValue([]);
        const conflict = new ConflictException({ code: "DUPLICATE_PAYMENT_REF" });
        mockInvoices.recordStandalonePayment.mockRejectedValue(conflict);
        await expect(service.approve("req-cash", decidedBy)).rejects.toBe(conflict);
        expect(buyerPaymentRequest.updateMany).not.toHaveBeenCalled();
      });
    });

    describe("row 615 — the claim and the link commit inside the payment transaction", () => {
      const pending = {
        id: "req-cash",
        tenantId: "tenant-1",
        customerId: "cust-1",
        kind: "CASH",
        status: "PENDING",
        amount: 300,
        reference: "receipt 7",
        note: null,
      };

      /** The `tx` the payment transaction hands the hook: only the request model matters here. */
      function fakeTx(count: number) {
        return { buyerPaymentRequest: { updateMany: jest.fn().mockResolvedValue({ count }) } };
      }

      beforeEach(() => {
        buyerPaymentRequest.findFirst.mockResolvedValue(pending);
        prisma.invoice.findMany.mockResolvedValue([]);
        mockInvoices.recordStandalonePayment.mockResolvedValue({
          paymentGroupId: "pg-1",
          excess: 0,
        });
      });

      it("makes NO write to the request outside the payment transaction (no pre-claim)", async () => {
        await service.approve("req-cash", decidedBy);

        // Master claimed PENDING -> APPROVED up front, in its own write; a crash before the money
        // committed left an APPROVED request with no payment. The only write is the in-tx hook.
        expect(buyerPaymentRequest.updateMany).not.toHaveBeenCalled();
        expect(buyerPaymentRequest.update).not.toHaveBeenCalled();
      });

      it("hands recordStandalonePayment an inTx hook and keeps the buyer's reference as entered", async () => {
        await service.approve("req-cash", decidedBy);

        const [dto, opts] = mockInvoices.recordStandalonePayment.mock.calls[0];
        expect(dto.reference).toBe("receipt 7");
        expect(dto.method).toBe("CASH");
        expect(opts).toEqual({
          source: "STAFF_ALLOCATION", // SA-1124 PR-1b: a staff approval is gated
          allocationCheck: "WITHIN_BALANCE",
          inTx: expect.any(Function),
          by: { via: "BUYER_ONLINE", userId: "user-1" },
        });
      });

      // W-1503 K2a: the recorder carries the approver's role and impersonation, so a support approval leaves its
      // `payment.recorded-by-support` row at the door (the door writes it for any `by.impersonatedBy`).
      it.each([
        [
          "an impersonated approve names the support admin",
          { id: "user-1", username: "operator", role: "OPERATOR", impersonatedBy: "admin-9" },
          { via: "BUYER_ONLINE", userId: "user-1", impersonatedBy: "admin-9" },
        ],
        [
          "a direct SUPER_ADMIN approve names itself",
          { id: "sa-1", username: "root", role: "SUPER_ADMIN", impersonatedBy: undefined },
          { via: "BUYER_ONLINE", userId: "sa-1", impersonatedBy: "sa-1" },
        ],
        [
          "an ordinary operator approve names no admin",
          { id: "user-1", username: "operator", role: "OPERATOR", impersonatedBy: undefined },
          { via: "BUYER_ONLINE", userId: "user-1" },
        ],
      ])("the recorder: %s", async (_name, who, expected) => {
        await service.approve("req-cash", who);

        expect(mockInvoices.recordStandalonePayment.mock.calls[0][1].by).toEqual(expected);
      });

      it("the hook claims PENDING -> APPROVED and writes the link in ONE tenant-scoped compare-and-set", async () => {
        await service.approve("req-cash", decidedBy);
        const { inTx } = mockInvoices.recordStandalonePayment.mock.calls[0][1];
        const tx = fakeTx(1);

        await inTx(tx, { payments: [], paymentGroupId: "pg-1", excess: 0 });

        expect(tx.buyerPaymentRequest.updateMany).toHaveBeenCalledTimes(1);
        expect(tx.buyerPaymentRequest.updateMany).toHaveBeenCalledWith({
          where: { id: "req-cash", tenantId: "tenant-1", status: "PENDING" },
          data: {
            status: "APPROVED",
            decidedById: "user-1",
            decidedByName: "operator",
            decidedAt: expect.any(Date),
            paymentGroupId: "pg-1",
          },
        });
      });

      it("the hook throws 'already decided' when the compare-and-set loses, which rolls the money back", async () => {
        await service.approve("req-cash", decidedBy);
        const { inTx } = mockInvoices.recordStandalonePayment.mock.calls[0][1];

        await expect(
          inTx(fakeTx(0), { payments: [], paymentGroupId: "pg-1", excess: 0 }),
        ).rejects.toThrow("Request already decided");
      });

      it("never reopens the request when the payment transaction throws (retry credits once)", async () => {
        mockInvoices.recordStandalonePayment.mockRejectedValue(new Error("link write failed"));

        await expect(service.approve("req-cash", decidedBy)).rejects.toThrow("link write failed");

        // Master's catch wrote status PENDING back after the money had committed: 300 became 600.
        expect(buyerPaymentRequest.update).not.toHaveBeenCalled();
        expect(buyerPaymentRequest.updateMany).not.toHaveBeenCalled();
      });

      it("a loser whose stale allocation conflicts reports 'already decided' once the winner committed", async () => {
        mockInvoices.recordStandalonePayment.mockRejectedValue(
          new Error("changed while preparing"),
        );
        buyerPaymentRequest.findFirst
          .mockResolvedValueOnce(pending)
          .mockResolvedValueOnce({ ...pending, status: "APPROVED" });

        await expect(service.approve("req-cash", decidedBy)).rejects.toThrow(
          "Request already decided",
        );
      });

      it("keeps the ORIGINAL error when the decided-status re-read itself fails", async () => {
        mockInvoices.recordStandalonePayment.mockRejectedValue(new Error("link write failed"));
        buyerPaymentRequest.findFirst
          .mockResolvedValueOnce(pending)
          .mockRejectedValueOnce(new Error("connection lost"));

        await expect(service.approve("req-cash", decidedBy)).rejects.toThrow("link write failed");
      });
    });
  });

  // ─── cancelOwn (invariants 5, 6) ─────────────────────────────────────────────
  //
  // cancelOwn must never write money — settlement is reachable exclusively
  // from settleByPaymentIntent. These pin the money-free cancel-after-charge
  // guard: expireCheckout is always attempted, and its 3-way outcome decides
  // whether the cancel proceeds or is refused.

  describe("cancelOwn", () => {
    const cardRequest = {
      id: "req-card",
      tenantId: "tenant-1",
      customerId: "cust-1",
      buyerAccountId: "buyer-1",
      kind: "CARD",
      status: "PENDING",
      amount: 100,
      stripeSessionId: "cs_test_1",
    };

    it("refuses to cancel — and records nothing — when the provider reports the session already completed", async () => {
      buyerPaymentRequest.findFirst.mockResolvedValue(cardRequest);
      mockConnect.lastKnownAccount.mockResolvedValue("acct_1");
      mockProvider.expireCheckout.mockResolvedValue({ outcome: "already_completed" });

      await expect(service.cancelOwn("buyer-1", "cust-1", "req-card")).rejects.toThrow(
        "already went through",
      );
      expect(mockInvoices.recordStandalonePayment).not.toHaveBeenCalled();
      expect(buyerPaymentRequest.updateMany).not.toHaveBeenCalled();
    });

    it("cancels once the provider confirms the session expired", async () => {
      buyerPaymentRequest.findFirst.mockResolvedValue(cardRequest);
      buyerPaymentRequest.updateMany.mockResolvedValue({ count: 1 });
      mockConnect.lastKnownAccount.mockResolvedValue("acct_1");
      mockProvider.expireCheckout.mockResolvedValue({ outcome: "expired" });

      await expect(service.cancelOwn("buyer-1", "cust-1", "req-card")).resolves.toEqual({
        cancelled: true,
      });
      expect(mockProvider.expireCheckout).toHaveBeenCalledWith("acct_1", "cs_test_1");
      expect(mockInvoices.recordStandalonePayment).not.toHaveBeenCalled();
    });

    it("cancels an already-expired session the same way", async () => {
      buyerPaymentRequest.findFirst.mockResolvedValue(cardRequest);
      buyerPaymentRequest.updateMany.mockResolvedValue({ count: 1 });
      mockConnect.lastKnownAccount.mockResolvedValue("acct_1");
      mockProvider.expireCheckout.mockResolvedValue({ outcome: "already_expired" });

      await expect(service.cancelOwn("buyer-1", "cust-1", "req-card")).resolves.toEqual({
        cancelled: true,
      });
    });

    it("still expires the session when the seller has since disconnected Stripe, instead of locking the buyer out", async () => {
      buyerPaymentRequest.findFirst.mockResolvedValue(cardRequest);
      buyerPaymentRequest.updateMany.mockResolvedValue({ count: 1 });
      // getStatus/chargeableAccount both report null once disconnectedAt is
      // set; lastKnownAccount is what keeps the session reachable.
      mockConnect.getStatus.mockResolvedValue({ stripeAccountId: null, chargesEnabled: false });
      mockConnect.lastKnownAccount.mockResolvedValue("acct_1");
      mockProvider.expireCheckout.mockResolvedValue({ outcome: "expired" });

      await expect(service.cancelOwn("buyer-1", "cust-1", "req-card")).resolves.toEqual({
        cancelled: true,
      });
      expect(mockProvider.expireCheckout).toHaveBeenCalledWith("acct_1", "cs_test_1");
    });

    it("refuses to cancel when no account id was ever stored for the seller", async () => {
      buyerPaymentRequest.findFirst.mockResolvedValue(cardRequest);
      mockConnect.lastKnownAccount.mockResolvedValue(null);

      await expect(service.cancelOwn("buyer-1", "cust-1", "req-card")).rejects.toThrow(
        BadRequestException,
      );
      expect(mockProvider.expireCheckout).not.toHaveBeenCalled();
      expect(buyerPaymentRequest.updateMany).not.toHaveBeenCalled();
    });

    it("refuses to cancel when the provider call fails", async () => {
      buyerPaymentRequest.findFirst.mockResolvedValue(cardRequest);
      mockConnect.lastKnownAccount.mockResolvedValue("acct_1");
      mockProvider.expireCheckout.mockRejectedValue(new Error("network"));

      await expect(service.cancelOwn("buyer-1", "cust-1", "req-card")).rejects.toThrow(
        BadRequestException,
      );
      expect(buyerPaymentRequest.updateMany).not.toHaveBeenCalled();
    });

    it("cancels a cash request without touching the provider", async () => {
      buyerPaymentRequest.findFirst.mockResolvedValue({
        ...cardRequest,
        id: "req-cash",
        kind: "CASH",
        stripeSessionId: null,
      });
      buyerPaymentRequest.updateMany.mockResolvedValue({ count: 1 });

      await expect(service.cancelOwn("buyer-1", "cust-1", "req-cash")).resolves.toEqual({
        cancelled: true,
      });
      expect(mockConnect.lastKnownAccount).not.toHaveBeenCalled();
      expect(mockProvider.expireCheckout).not.toHaveBeenCalled();
    });
  });

  // ─── open-request unique-violation catch (invariant 8) ──────────────────────

  describe("open-request race (P2002 on create)", () => {
    it("createCashRequest turns a unique-violation race into a friendly BadRequest", async () => {
      buyerPaymentRequest.findFirst.mockResolvedValue(null); // pre-check sees no open request
      prisma.customer.findFirst.mockResolvedValue({ businessName: "Acme Retail" });
      buyerPaymentRequest.create.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError("Unique constraint failed", {
          code: "P2002",
          clientVersion: "7.8.0",
        }),
      );

      await expect(
        service.createCashRequest({
          tenantId: "tenant-1",
          customerId: "cust-1",
          buyerAccountId: "buyer-1",
          amount: 10,
        }),
      ).rejects.toThrow(BadRequestException);
      expect(mockGateway.emitBuyerPaymentRequest).not.toHaveBeenCalled();
    });

    it.each(["TEST", "DEMO", "INTERNAL", null])(
      "W-1464: createCardRequest for class %p is the coded 409 with no request row and no Stripe session",
      async (cls) => {
        buyerPaymentRequest.findFirst.mockResolvedValue(null);
        mockConnect.chargeableAccount.mockResolvedValue("acct_1");
        prisma.invoice.findMany.mockResolvedValue([
          invoiceRow({
            id: "inv-1",
            invoiceNumber: "INV-0001",
            issueDate: new Date("2026-01-01"),
            total: 40,
          }),
        ]);
        prisma.customer.findFirst.mockResolvedValue({ businessName: "Acme Retail", email: null });
        prisma.tenant.findUnique.mockResolvedValue({ name: "Acme", class: cls });
        buyerPaymentRequest.create.mockResolvedValue({ id: "req-1" });
        mockProvider.createHostedCheckout.mockResolvedValue({
          sessionId: "cs_1",
          url: "https://x",
        });
        await expect(
          service.createCardRequest({
            tenantId: "tenant-1",
            tenantSlug: "acme",
            customerId: "cust-1",
            buyerAccountId: "buyer-1",
            amount: 10,
          }),
        ).rejects.toMatchObject({ status: 409, response: { code: "LIVE_PAYMENTS_OFF" } });
        expect(buyerPaymentRequest.create).not.toHaveBeenCalled();
        expect(mockProvider.createHostedCheckout).not.toHaveBeenCalled();
      },
    );

    it("createCardRequest turns a unique-violation race into a friendly BadRequest", async () => {
      buyerPaymentRequest.findFirst.mockResolvedValue(null);
      mockConnect.chargeableAccount.mockResolvedValue("acct_1");
      prisma.invoice.findMany.mockResolvedValue([
        invoiceRow({
          id: "inv-1",
          invoiceNumber: "INV-0001",
          issueDate: new Date("2026-01-01"),
          total: 40,
        }),
      ]);
      prisma.customer.findFirst.mockResolvedValue({ businessName: "Acme Retail", email: null });
      buyerPaymentRequest.create.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError("Unique constraint failed", {
          code: "P2002",
          clientVersion: "7.8.0",
        }),
      );

      await expect(
        service.createCardRequest({
          tenantId: "tenant-1",
          tenantSlug: "acme",
          customerId: "cust-1",
          buyerAccountId: "buyer-1",
          amount: 10,
        }),
      ).rejects.toThrow(BadRequestException);
      expect(mockProvider.createHostedCheckout).not.toHaveBeenCalled();
    });
  });

  // ─── fromInvoiceId validation ─────────────────────────────────────────────────

  describe("fromInvoiceId validation", () => {
    it("createCashRequest rejects a fromInvoiceId that does not belong to the customer", async () => {
      buyerPaymentRequest.findFirst.mockResolvedValue(null);
      prisma.invoice.findFirst.mockResolvedValue(null); // not found for this customer

      await expect(
        service.createCashRequest({
          tenantId: "tenant-1",
          customerId: "cust-1",
          buyerAccountId: "buyer-1",
          amount: 10,
          fromInvoiceId: "inv-other-customer",
        }),
      ).rejects.toThrow(BadRequestException);
      expect(buyerPaymentRequest.create).not.toHaveBeenCalled();
    });

    it("createCashRequest accepts a fromInvoiceId that does belong to the customer", async () => {
      buyerPaymentRequest.findFirst.mockResolvedValue(null);
      prisma.invoice.findFirst.mockResolvedValue({ id: "inv-1" });
      prisma.invoice.findMany.mockResolvedValue([
        invoiceRow({
          id: "inv-1",
          invoiceNumber: "INV-1",
          issueDate: new Date("2026-01-01"),
          total: 50,
        }),
      ]);
      prisma.customer.findFirst.mockResolvedValue({ businessName: "Acme Retail" });
      buyerPaymentRequest.create.mockResolvedValue({
        id: "req-1",
        kind: "CASH",
        status: "PENDING",
        amount: 10,
        createdAt: new Date(),
      });

      await expect(
        service.createCashRequest({
          tenantId: "tenant-1",
          customerId: "cust-1",
          buyerAccountId: "buyer-1",
          amount: 10,
          fromInvoiceId: "inv-1",
        }),
      ).resolves.toMatchObject({ id: "req-1" });
    });
  });

  // ─── SA-1148: the chosen invoice is paid first ──────────────────────────────

  describe("chosen invoice first (SA-1148)", () => {
    const A = () =>
      invoiceRow({
        id: "inv-a",
        invoiceNumber: "INV-A",
        issueDate: new Date("2026-01-01"),
        total: 100,
      });
    const B = (paid = 0) =>
      invoiceRow({
        id: "inv-b",
        invoiceNumber: "INV-B",
        issueDate: new Date("2026-02-01"),
        total: 100,
        paid,
      });
    const applied = (r: { allocations: Array<{ invoiceId: string; amount: number }> }) =>
      r.allocations.map((a) => [a.invoiceId, a.amount]);

    it("case 1/3/4/5: the chosen newer invoice takes the money first, the remainder goes oldest first, the rest is excess", async () => {
      prisma.invoice.findMany.mockResolvedValue([A(), B()]);
      expect(applied(await service.buildAllocation("cust-1", 100, "inv-b"))).toEqual([
        ["inv-b", 100],
      ]);
      expect(applied(await service.buildAllocation("cust-1", 150, "inv-b"))).toEqual([
        ["inv-b", 100],
        ["inv-a", 50],
      ]);
      const over = await service.buildAllocation("cust-1", 250, "inv-b");
      expect(applied(over)).toEqual([
        ["inv-b", 100],
        ["inv-a", 100],
      ]);
      expect(over.excess).toBe(50);
      expect(applied(await service.buildAllocation("cust-1", 40, "inv-b"))).toEqual([
        ["inv-b", 40],
      ]);
    });

    it("case 8: a chosen invoice whose live balance fell takes only that balance, the rest follows", async () => {
      prisma.invoice.findMany.mockResolvedValue([A(), B(70)]);
      expect(applied(await service.buildAllocation("cust-1", 100, "inv-b"))).toEqual([
        ["inv-b", 30],
        ["inv-a", 70],
      ]);
    });

    it("case 6/7: a chosen invoice that is no longer open is skipped (never refused) and flagged", async () => {
      prisma.invoice.findMany.mockResolvedValue([A()]); // B is void or paid: not in the open read
      const r = await service.buildAllocation("cust-1", 100, "inv-b");
      expect(applied(r)).toEqual([["inv-a", 100]]);
      expect(r.chosenSkipped).toBe(true);
    });

    it("case 10: no chosen invoice is oldest first, unflagged", async () => {
      prisma.invoice.findMany.mockResolvedValue([A(), B()]);
      const r = await service.buildAllocation("cust-1", 150, null);
      expect(applied(r)).toEqual([
        ["inv-a", 100],
        ["inv-b", 50],
      ]);
      expect(r.chosenSkipped).toBe(false);
    });

    it("case 6: approve of a cash request whose chosen invoice closed lands oldest first with one log line, no refusal", async () => {
      const warn = jest.spyOn((service as any).logger, "warn").mockImplementation(() => undefined);
      buyerPaymentRequest.findFirst.mockResolvedValue({
        id: "req-1",
        tenantId: "tenant-1",
        customerId: "cust-1",
        kind: "CASH",
        status: "PENDING",
        amount: 100,
        invoiceId: "inv-b",
      });
      prisma.invoice.findMany.mockResolvedValue([A()]);
      mockInvoices.recordStandalonePayment.mockResolvedValue({ paymentGroupId: "pg-1", excess: 0 });
      await service.approve("req-1", {
        id: "u-1",
        username: "op",
        role: "OPERATOR",
        impersonatedBy: undefined,
      });
      expect(mockInvoices.recordStandalonePayment.mock.calls[0][0].allocations).toEqual([
        { invoiceId: "inv-a", amount: 100 },
      ]);
      expect(warn.mock.calls.filter((c) => String(c[0]).includes("req-1"))).toHaveLength(1);
    });

    it("case 1: approve of a cash request carrying the newer invoice pays that one", async () => {
      buyerPaymentRequest.findFirst.mockResolvedValue({
        id: "req-1",
        tenantId: "tenant-1",
        customerId: "cust-1",
        kind: "CASH",
        status: "PENDING",
        amount: 100,
        invoiceId: "inv-b",
      });
      prisma.invoice.findMany.mockResolvedValue([A(), B()]);
      mockInvoices.recordStandalonePayment.mockResolvedValue({ paymentGroupId: "pg-1", excess: 0 });
      await service.approve("req-1", {
        id: "u-1",
        username: "op",
        role: "OPERATOR",
        impersonatedBy: undefined,
      });
      expect(mockInvoices.recordStandalonePayment.mock.calls[0][0].allocations).toEqual([
        { invoiceId: "inv-b", amount: 100 },
      ]);
    });

    it("case 2: the card settle of a request carrying the newer invoice pays that one", async () => {
      buyerPaymentRequest.findFirst.mockResolvedValue({
        id: "req-1",
        tenantId: "tenant-1",
        customerId: "cust-1",
        amount: 100,
        status: "PENDING",
        stripeSessionId: "cs_test_123",
        invoiceId: "inv-b",
      });
      buyerPaymentRequest.updateMany.mockResolvedValue({ count: 1 });
      prisma.invoice.findMany.mockResolvedValue([A(), B()]);
      mockInvoices.recordStandalonePayment.mockResolvedValue({ paymentGroupId: "pg-1", excess: 0 });
      await service.settleByPaymentIntent(piSucceededEvent({ amountDollars: 100 }) as any);
      expect(mockInvoices.recordStandalonePayment.mock.calls[0][0].allocations).toEqual([
        { invoiceId: "inv-b", amount: 100 },
      ]);
    });

    it("case 7: a card settle whose chosen invoice was paid before the webhook lands oldest first and is never refused", async () => {
      const warn = jest.spyOn((service as any).logger, "warn").mockImplementation(() => undefined);
      buyerPaymentRequest.findFirst.mockResolvedValue({
        id: "req-1",
        tenantId: "tenant-1",
        customerId: "cust-1",
        amount: 100,
        status: "PENDING",
        stripeSessionId: "cs_test_123",
        invoiceId: "inv-b",
      });
      buyerPaymentRequest.updateMany.mockResolvedValue({ count: 1 });
      prisma.invoice.findMany.mockResolvedValue([A()]);
      mockInvoices.recordStandalonePayment.mockResolvedValue({ paymentGroupId: "pg-1", excess: 0 });
      await expect(
        service.settleByPaymentIntent(piSucceededEvent({ amountDollars: 100 }) as any),
      ).resolves.toEqual({ handled: true });
      expect(mockInvoices.recordStandalonePayment.mock.calls[0][0].allocations).toEqual([
        { invoiceId: "inv-a", amount: 100 },
      ]);
      expect(warn.mock.calls.filter((c) => String(c[0]).includes("req-1"))).toHaveLength(1);
    });

    it("case 6: the operator's allocation preview shows where the cash will land (the chosen invoice first, A when it closed)", async () => {
      const row = (invoiceId: string | null) => ({
        id: "req-1",
        kind: "CASH",
        status: "PENDING",
        amount: 100,
        note: null,
        reference: null,
        customerId: "cust-1",
        customer: { businessName: "Acme", contactName: "Pat" },
        createdAt: new Date(),
        decidedAt: null,
        decidedByName: null,
        outcome: null,
        providerPaymentId: null,
        invoiceId,
      });
      prisma.invoice.findMany.mockResolvedValue([A(), B()]);
      buyerPaymentRequest.findMany.mockResolvedValue([row("inv-b")]);
      const open: any[] = await service.listForTenant("PENDING");
      expect(open[0].allocationPreview.map((l: any) => l.invoiceId)).toEqual(["inv-b"]);
      prisma.invoice.findMany.mockResolvedValue([A()]);
      const closed: any[] = await service.listForTenant("PENDING");
      expect(closed[0].allocationPreview.map((l: any) => l.invoiceId)).toEqual(["inv-a"]);
    });

    it("case 9: a request naming an invoice that is already paid is a 400 at creation, no row", async () => {
      buyerPaymentRequest.findFirst.mockResolvedValue(null);
      prisma.invoice.findFirst.mockResolvedValue({ id: "inv-b" }); // belongs to the customer
      prisma.invoice.findMany.mockResolvedValue([A()]); // but is not open any more
      for (const call of [
        () =>
          service.createCashRequest({
            tenantId: "tenant-1",
            customerId: "cust-1",
            buyerAccountId: "buyer-1",
            amount: 10,
            fromInvoiceId: "inv-b",
          }),
        () =>
          service.createCardRequest({
            tenantId: "tenant-1",
            tenantSlug: "acme",
            customerId: "cust-1",
            buyerAccountId: "buyer-1",
            amount: 10,
            fromInvoiceId: "inv-b",
          }),
      ]) {
        await expect(call()).rejects.toThrow("That invoice is already paid.");
      }
      expect(buyerPaymentRequest.create).not.toHaveBeenCalled();
    });

    it("the Checkout description names the chosen invoice, and keeps oldest-first wording without one", async () => {
      buyerPaymentRequest.findFirst.mockResolvedValue(null);
      prisma.invoice.findFirst.mockResolvedValue({ id: "inv-b" });
      prisma.invoice.findMany.mockResolvedValue([A(), B()]);
      mockConnect.chargeableAccount.mockResolvedValue("acct_1");
      prisma.customer.findFirst.mockResolvedValue({ businessName: "Acme Retail", email: null });
      buyerPaymentRequest.create.mockResolvedValue({ id: "req-1" });
      mockProvider.createHostedCheckout.mockResolvedValue({ sessionId: "cs_1", url: "https://x" });
      const start = (fromInvoiceId?: string) =>
        service.createCardRequest({
          tenantId: "tenant-1",
          tenantSlug: "acme",
          customerId: "cust-1",
          buyerAccountId: "buyer-1",
          amount: 100,
          fromInvoiceId,
        });
      await start("inv-b");
      expect(mockProvider.createHostedCheckout.mock.calls[0][0].description).toContain(
        "applied to invoice INV-B first",
      );
      await start();
      expect(mockProvider.createHostedCheckout.mock.calls[1][0].description).toContain(
        "applied to your oldest open invoices first",
      );
      expect(buyerPaymentRequest.create.mock.calls[0][0].data.invoiceId).toBe("inv-b");
    });

    it("case 5: the buyer preview puts the chosen invoice first", async () => {
      prisma.invoice.findMany.mockResolvedValue([A(), B()]);
      const r = await service.previewAllocation("cust-1", 100, "inv-b");
      expect(r.lines.map((l) => l.invoiceId)).toEqual(["inv-b"]);
    });
  });

  // ─── status query DTO validation ─────────────────────────────────────────────

  describe("ListPaymentRequestsDto (controller status-query validation)", () => {
    it("rejects a status value outside the enum", async () => {
      const dto = plainToInstance(ListPaymentRequestsDto, { status: "NOT_A_REAL_STATUS" });
      const errors = await validate(dto);
      expect(errors.length).toBeGreaterThan(0);
    });

    it("accepts a real status value, and accepts an absent one", async () => {
      expect(
        await validate(plainToInstance(ListPaymentRequestsDto, { status: "PENDING" })),
      ).toHaveLength(0);
      expect(await validate(plainToInstance(ListPaymentRequestsDto, {}))).toHaveLength(0);
    });
  });
});
