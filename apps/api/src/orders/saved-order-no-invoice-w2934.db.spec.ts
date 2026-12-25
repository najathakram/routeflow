/**
 * W-2934, real Postgres: createSale commits the order, then builds its invoice with the REAL InvoicesService. When that
 * step is cut off, the answer says the order is saved and the invoice is missing, and finishing it (the same key again,
 * or the order page's invoice button) never makes a second order or invoice.
 * Test tenant only (assertTestTenant); DB lane.
 */
jest.mock("../invoices/invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({
    getOrGenerate: jest.fn().mockResolvedValue("https://example.com/invoice.pdf"),
  })),
}));
jest.mock("../storage/compress.util", () => ({
  compressDocument: jest.fn(),
}));

import { Test, TestingModule } from "@nestjs/testing";
import { randomUUID } from "crypto";
import { InvoicesService } from "../invoices/invoices.service";
import { InvoicePdfService } from "../invoices/invoice-pdf.service";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { RouteFlowGateway } from "../gateways/routeflow.gateway";
import { EmailService } from "../email/email.service";
import { SystemConfigService } from "../system-config/system-config.service";
import { RegulatedLedgerService } from "../regulated/regulated-ledger.service";
import { AuthorizationGuardService } from "../authorizations/authorization-guard.service";
import { CreditNotesService } from "../credit-notes/credit-notes.service";
import { MessagingService } from "../messaging/messaging.service";
import { StorageService } from "../storage/storage.service";
import { EntitlementsService } from "../billing/entitlements.service";
import { entitlementAuthorityFromEntitlements } from "../testing/entitlement-authority-provider";
import { CommissionEngineService } from "../sales-agents/commission-engine.service";
import { EstimatesService } from "../estimates/estimates.service";
import { NumberingService } from "../import/numbering.service";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { SellingRestrictionsService } from "../selling-restrictions/selling-restrictions.service";
import { AfterCommit } from "../common/after-commit";

import { Logger } from "@nestjs/common";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { lookForInvoice } from "../invoices/billed-meanwhile";
import { finalizeInvoiceFirstSale } from "./invoice-first-sale";
import { splitInvoiceRetry } from "../invoices/split-invoice-retry";
import { OrdersService } from "./orders.service";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

describeDb("W-2934 the order is saved, its invoice is not", () => {
  const run = randomUUID().slice(0, 8);
  const slug = assertTestTenant(`qa-w2934-${run}`, "saved-order-no-invoice-w2934.db.spec.ts");
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let invoicesService: InvoicesService;
  let orders: any;
  let tenantId = "";
  let operatorId = "";
  let customerId = "";
  let productId = "";

  const mockGateway = {
    emitInvoiceUpdated: jest.fn(),
    emitOrderCreated: jest.fn(),
    emitOrderStatusChanged: jest.fn(),
    emitLowStock: jest.fn(),
    emitStopCompleted: jest.fn(),
    emitUrgentOrder: jest.fn(),
  };
  const mockEmailService = {
    sendInvoice: jest.fn().mockResolvedValue({ delivered: true, transport: "resend" }),
    isEmailConfigured: jest.fn().mockResolvedValue(true),
  };
  const mockSystemConfig = {
    get: jest.fn().mockResolvedValue(null),
    getAll: jest.fn().mockResolvedValue({}),
    set: jest.fn().mockResolvedValue(undefined),
  };
  const mockCreditNotes = {
    autoApplyOldestCreditsInTx: jest.fn().mockResolvedValue({ applied: 0, invoiceStatus: null }),
    settleOrderCreditsInTx: jest.fn().mockResolvedValue({ applied: 0, unapplied: 0 }),
    releaseInvoiceCreditsInTx: jest.fn().mockResolvedValue([]),
  };
  const mockMessaging = {
    notify: jest.fn().mockResolvedValue([]),
    notifyEvent: jest.fn().mockResolvedValue(undefined),
  };
  const mockStorage = {
    upload: jest.fn().mockResolvedValue("stored"),
    presignedUrl: jest.fn().mockResolvedValue("https://signed/url"),
    delete: jest.fn().mockResolvedValue(undefined),
  };
  // flag.msrp OFF: applyMsrpSnapshots no-ops.
  const mockEntitlements = { hasFlag: jest.fn().mockResolvedValue(false) };
  const mockCommissionEngine = {
    syncInvoiceCommissionSafe: jest.fn().mockResolvedValue(undefined),
    syncOrderInvoices: jest.fn().mockResolvedValue(undefined),
    removeInvoiceCommission: jest.fn().mockResolvedValue(undefined),
  };

  const staff = (): JwtPayload =>
    ({
      sub: operatorId,
      username: "operator",
      role: "OPERATOR",
      status: "ACTIVE",
      forcePasswordChange: false,
      tenantId,
      tenantSlug: slug,
    }) as JwtPayload;

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        InvoicesService,
        {
          provide: SellingRestrictionsService,
          useValue: { assertLinesSellable: jest.fn().mockResolvedValue(undefined) },
        },
        EstimatesService,
        NumberingService,
        { provide: PrismaService, useValue: prisma },
        { provide: RouteFlowGateway, useValue: mockGateway },
        { provide: EmailService, useValue: mockEmailService },
        { provide: InvoicePdfService, useValue: { getOrGenerate: jest.fn() } },
        { provide: SystemConfigService, useValue: mockSystemConfig },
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
        { provide: CreditNotesService, useValue: mockCreditNotes },
        { provide: MessagingService, useValue: mockMessaging },
        { provide: StorageService, useValue: mockStorage },
        { provide: EntitlementsService, useValue: mockEntitlements },
        entitlementAuthorityFromEntitlements, // #2241: EntitlementAuthority
        { provide: CommissionEngineService, useValue: mockCommissionEngine },
      ],
    }).compile();

    invoicesService = module.get(InvoicesService);
    orders = Object.assign(Object.create(OrdersService.prototype), {
      prisma,
      gateway: mockGateway,
      systemConfig: mockSystemConfig,
      entitlements: { hasFlag: async () => true },
      sellingRestrictions: { assertLinesSellable: async () => undefined },
      authGuard: { assertAuthorizedOrThrow: async () => undefined },
      promotionsService: { activeForCatalog: async () => [] },
      ledger: {},
      tenantCtx,
      invoicesService,
      logger: new Logger(OrdersService.name),
    });
    tenantId = (await prisma.tenant.create({ data: { slug, name: `W2934 ${slug}` } })).id;
    const user = (role: "OPERATOR" | "CUSTOMER") =>
      prisma.user.create({
        data: {
          email: `${role}-${run}@example.invalid`,
          username: `${role}-${run}`,
          role,
          tenantId,
        },
      });
    operatorId = (await user("OPERATOR")).id;
    customerId = (
      await prisma.customer.create({
        data: {
          userId: (await user("CUSTOMER")).id,
          businessName: "acme",
          contactName: "acme",
          tenantId,
        } as any,
      })
    ).id;
    productId = (
      await prisma.product.create({
        data: {
          name: `acme ${run}`,
          unit: "each",
          pricePerUnit: "2.50",
          currentStock: 1000,
          tenantId,
        } as any,
      })
    ).id;
  }, 120_000);

  afterAll(async () => {
    const where = { tenantId };
    for (const del of [
      () => prisma.invoiceItem.deleteMany({ where }),
      () => prisma.invoice.deleteMany({ where }),
      () => prisma.stockMovement.deleteMany({ where: { productId } }),
      () => prisma.orderItem.deleteMany({ where: { order: { tenantId } } }),
      () => prisma.order.deleteMany({ where }),
      () => prisma.product.deleteMany({ where }),
      () => prisma.customer.deleteMany({ where }),
      () => prisma.user.deleteMany({ where }),
      () => prisma.tenant.deleteMany({ where: { id: tenantId } }),
    ])
      await del().catch(() => undefined);
    await prisma?.$disconnect();
  });

  const ring = (key: string, extra: Record<string, unknown> = {}) =>
    tenantCtx.run(tenantId, () =>
      orders.createSale(
        {
          customerId,
          items: [{ productId, qty: 2 }],
          deliveredNow: true,
          idempotencyKey: key,
          ...extra,
        } as never,
        staff(),
      ),
    ) as Promise<any>;
  const failed = (p: Promise<unknown>) =>
    p.then(
      () => null,
      (e: any) => e,
    );
  const cutOff = () =>
    jest
      .spyOn(invoicesService, "createInvoiceFromOrder")
      .mockRejectedValueOnce(splitInvoiceRetry());
  const storedOrders = (key: string) =>
    prisma.order.findMany({ where: { tenantId, idempotencyKey: key } });
  const invoicesOf = (orderId: string) => prisma.invoice.findMany({ where: { orderId } });
  /** An order saved under `key` whose invoice step was cut off. */
  async function halfSale(key: string) {
    cutOff();
    await failed(ring(key));
    const [order] = await storedOrders(key);
    expect(await invoicesOf(order.id)).toHaveLength(0);
    return order;
  }
  const fact = (order: { id: string; orderNumber: string | null }) => ({
    orderId: order.id,
    saved: { orderId: order.id, orderNumber: order.orderNumber },
    missing: "invoice",
  });

  afterEach(() => jest.restoreAllMocks());

  it("a cut-off after the order committed names the saved order, never 'nothing was saved'", async () => {
    const key = `w2934-${randomUUID()}`;
    cutOff();
    const err = await failed(ring(key));
    const [order] = await storedOrders(key);
    expect(err.getStatus()).toBe(503);
    expect(err.getResponse().message).not.toMatch(/nothing was saved/i);
    expect(err.getResponse()).toMatchObject({ code: "SALE_INVOICE_CREATE_FAILED", ...fact(order) });
  }, 60_000);

  it("an invoice step the database refuses names the saved order and the missing invoice", async () => {
    const key = `w2934-${randomUUID()}`;
    const err = await failed(ring(key, { terms: "Net\u000030" }));
    const [order] = await storedOrders(key);
    expect(await invoicesOf(order.id)).toHaveLength(0);
    expect(err.getStatus()).toBe(500);
    expect(err.getResponse()).toMatchObject({ code: "SALE_INVOICE_CREATE_FAILED", ...fact(order) });
  }, 60_000);

  it("Try again finishes the one order: one invoice, sent", async () => {
    const key = `w2934-${randomUUID()}`;
    const order = await halfSale(key);
    await ring(key);
    expect(await storedOrders(key)).toHaveLength(1);
    expect((await invoicesOf(order.id)).map((i) => i.status)).toEqual(["SENT"]);
  }, 60_000);

  /** Run `by` after the next invoice attempt has read the order's lines and before it writes: that attempt loses. */
  function beaten(by: () => Promise<unknown>) {
    const service = invoicesService as any;
    const real = service.resolveDefaultTerms.bind(service);
    jest.spyOn(service, "resolveDefaultTerms").mockImplementationOnce(async (id: unknown) => {
      await by();
      return real(id);
    });
  }
  const button = (orderId: string) =>
    tenantCtx.run(tenantId, () => invoicesService.createInvoiceFromOrder(orderId));
  const namesInvoice = (
    order: { id: string; orderNumber: string | null },
    inv: { id: string; invoiceNumber: string },
    missing: "nothing" | "rest",
  ) => ({
    code: "ORDER_LINE_CHANGED",
    invoiceId: inv.id,
    invoices: [{ id: inv.id, number: inv.invoiceNumber }],
    saved: { orderId: order.id, orderNumber: order.orderNumber },
    missing,
  });

  it.each([
    ["the same key", (key: string) => ring(key)],
    ["the order page's button", (_: string, orderId: string) => button(orderId)],
  ])(
    "Try again beaten by %s names the invoice that exists",
    async (_, winner) => {
      const key = `w2934-${randomUUID()}`;
      const order = await halfSale(key);
      beaten(() => winner(key, order.id));
      const err = await failed(ring(key));
      const made = await invoicesOf(order.id);
      expect(made).toHaveLength(1);
      expect(err.getStatus()).toBe(409);
      expect(err.getResponse()).toMatchObject(namesInvoice(order, made[0], "nothing"));
      expect(err.getResponse().message).not.toMatch(/nothing was billed/i);
      await ring(key);
      expect((await invoicesOf(order.id)).map((i) => i.status)).toEqual(["SENT"]);
    },
    60_000,
  );

  it("the order page's button beaten by Try again names the invoice too", async () => {
    const key = `w2934-${randomUUID()}`;
    const order = await halfSale(key);
    beaten(() => ring(key));
    const err = await failed(button(order.id));
    const made = await invoicesOf(order.id);
    expect(made).toHaveLength(1);
    expect(err.getResponse()).toMatchObject(namesInvoice(order, made[0], "nothing"));
  }, 60_000);

  it("beaten by an invoice for part of the order: names it, says the rest is not billed", async () => {
    const key = `w2934-${randomUUID()}`;
    const order = await halfSale(key);
    const [line] = await prisma.orderItem.findMany({ where: { orderId: order.id } });
    beaten(() =>
      tenantCtx.run(tenantId, () =>
        invoicesService.createPartialFromOrder(order.id, {
          items: [{ orderItemId: line.id, qty: 1 }],
        }),
      ),
    );
    const err = await failed(ring(key));
    const made = await invoicesOf(order.id);
    expect(made).toHaveLength(1);
    expect(err.getResponse()).toMatchObject(namesInvoice(order, made[0], "rest"));
  }, 60_000);

  it("lines changed for another reason keep today's words", async () => {
    const key = `w2934-${randomUUID()}`;
    const order = await halfSale(key);
    beaten(() => prisma.orderItem.updateMany({ where: { orderId: order.id }, data: { qty: 3 } }));
    const err = await failed(ring(key));
    expect(err.getResponse().message).toMatch(/nothing was billed/i);
    expect(err.getResponse().missing).toBeUndefined();
  }, 60_000);

  it.each([
    ["the same key twice", (key: string) => ring(key)],
    ["Try again and the order page's button", (_: string, orderId: string) => button(orderId)],
  ])(
    "%s at once makes one invoice, and a loser names it",
    async (_, other) => {
      const key = `w2934-${randomUUID()}`;
      const order = await halfSale(key);
      const both = await Promise.allSettled([ring(key), other(key, order.id)]);
      const made = await invoicesOf(order.id);
      expect(await storedOrders(key)).toHaveLength(1);
      expect(made).toHaveLength(1);
      for (const r of both)
        if (r.status === "rejected")
          expect(r.reason.getResponse()).toMatchObject(namesInvoice(order, made[0], "nothing"));
    },
    60_000,
  );

  /** The invoice step is cut off after `made` has run: somebody else (or the step itself) left an invoice behind. */
  function cutOffAfter(made: (orderId: string) => Promise<unknown>) {
    jest
      .spyOn(invoicesService, "createInvoiceFromOrder")
      .mockImplementationOnce(async (orderId: string) => {
        await made(orderId);
        throw splitInvoiceRetry();
      });
  }
  const billOne = async (orderId: string) => {
    const [line] = await prisma.orderItem.findMany({ where: { orderId } });
    await tenantCtx.run(tenantId, () =>
      invoicesService.createPartialFromOrder(orderId, {
        items: [{ orderItemId: line.id, qty: 1 }],
      }),
    );
  };
  const all = async (orderId: string) =>
    (await prisma.invoice.findMany({ where: { orderId }, orderBy: { createdAt: "asc" } })).map(
      (i) => ({ id: i.id, number: i.invoiceNumber }),
    );

  it("a cut-off that left the whole order billed names that invoice, not 'isn't there'", async () => {
    const key = `w2934-${randomUUID()}`;
    const order = await halfSale(key);
    const real = invoicesService.createInvoiceFromOrder.bind(invoicesService);
    cutOffAfter((id) => tenantCtx.run(tenantId, () => real(id)));
    const err = await failed(ring(key));
    const invoices = await all(order.id);
    expect(err.getResponse()).toMatchObject({
      missing: "nothing",
      invoices,
      invoiceId: invoices[0].id,
    });
  }, 60_000);

  it("part billed: names every invoice and says the rest is not billed", async () => {
    const key = `w2934-${randomUUID()}`;
    const order = await halfSale(key);
    cutOffAfter(billOne);
    const err = await failed(ring(key));
    expect(err.getResponse()).toMatchObject({ missing: "rest", invoices: await all(order.id) });
  }, 60_000);

  it("lines changed on an order with an earlier part invoice keep today's words", async () => {
    const key = `w2934-${randomUUID()}`;
    const order = await halfSale(key);
    await billOne(order.id);
    beaten(() => prisma.orderItem.updateMany({ where: { orderId: order.id }, data: { qty: 3 } }));
    const err = await failed(ring(key));
    expect(err.getResponse().message).toMatch(/nothing was billed/i);
    expect(err.getResponse().missing).toBeUndefined();
  }, 60_000);

  it.each(["VOID", "WRITTEN_OFF"] as const)(
    "with only a %s invoice it claims neither that one is there nor that none is",
    async (status) => {
      const key = `w2934-${randomUUID()}`;
      const order = await halfSale(key);
      await billOne(order.id);
      await prisma.invoice.updateMany({ where: { orderId: order.id }, data: { status } });
      await expect(lookForInvoice(prisma, order)).resolves.toMatchObject({ missing: "unchecked" });
    },
    60_000,
  );

  it("a failed delivery stamp keeps the order and says its invoice is missing", async () => {
    const key = `w2934-${randomUUID()}`;
    jest
      .spyOn(require("./delivered-stamp"), "markSaleDelivered")
      .mockRejectedValueOnce(new Error("connection lost"));
    const err = await failed(ring(key));
    const [order] = await storedOrders(key);
    expect(err.getResponse()).toMatchObject({ orderId: order.id, ...fact(order) });
  }, 60_000);

  it("a draft whose invoice step is cut off is told as a draft", async () => {
    const key = `w2934-${randomUUID()}`;
    cutOff();
    const err = await failed(ring(key, { asDraft: true, deliveredNow: false }));
    const [order] = await storedOrders(key);
    expect(order.status).toBe("DRAFT");
    expect(err.getResponse().saved.status).toBe("draft");
  }, 60_000);

  it("a finalize cut off after its delivery does not call the order a draft", async () => {
    const key = `w2934-${randomUUID()}`;
    const draft = {
      customerId,
      items: [{ productId, qty: 2 }],
      idempotencyKey: key,
      asDraft: true,
    };
    cutOff(); // the draft is saved without its invoice
    await failed(
      tenantCtx.run(tenantId, () =>
        orders.createSale(draft as never, staff(), { invoiceFirstDraft: true }),
      ),
    );
    cutOff();
    const err = await failed(
      tenantCtx.run(tenantId, () => finalizeInvoiceFirstSale(orders, staff(), key)),
    );
    const [order] = await storedOrders(key);
    expect(order.status).toBe("DELIVERED");
    expect(err.getResponse().saved).toEqual({ orderId: order.id, orderNumber: order.orderNumber });
  }, 60_000);

  it("Try again after the order moved on records the order, outside the ids an old page reads", async () => {
    const key = `w2934-${randomUUID()}`;
    const order = await halfSale(key);
    await prisma.order.update({ where: { id: order.id }, data: { status: "CONFIRMED" } });
    const body = (await failed(ring(key))).getResponse();
    expect(body.recorded).toEqual({ orderId: order.id, orderNumber: order.orderNumber });
    expect([body.orderId, body.invoiceId]).toEqual([undefined, undefined]);
  }, 60_000);
});
