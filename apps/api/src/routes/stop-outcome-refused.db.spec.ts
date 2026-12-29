/**
 * SA-1101 (Batch 3): what a stop close makes each order, end to end on real Postgres.
 * RO-1 (refuse every line -> REFUSED, one ORDER_REFUSED, draft invoice $ OBSERVED), RO-2 (mixed stop),
 * RO-3 (short line stays DELIVERED), RO-13 (the bare /complete path), RO-4 (reopen clears deliveredAt),
 * RO-6/6b/6c (B785: every line with something left needs an entry), RO-5/5b (startedAt on complete only).
 * (RO-9, a return on a REFUSED order, is in returns/returns-refused-order.db.spec.ts.)
 *
 * The REAL RoutesService and InvoicesService run; every other collaborator is mocked at the module boundary
 * as complete-on-account-short.db.spec.ts does. Collected only by jest.db.config.js (npm run local:test:db).
 *
 * SAFETY: throwaway qa-sa1101-<run>-<n>-<label> tenants approved by assertTestTenant; afterAll deletes exactly
 * the tenants THIS run created, best-effort.
 */

jest.mock("../invoices/invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({
    getOrGenerate: jest.fn().mockResolvedValue("https://example.com/invoice.pdf"),
  })),
}));
jest.mock("../storage/compress.util", () => ({
  compressDocument: jest.fn(),
  compressImage: jest.fn(),
}));

import { Test, TestingModule } from "@nestjs/testing";
import { ConfigService } from "@nestjs/config";
import { randomUUID } from "crypto";
import { RoutesService } from "./routes.service";
import { updateStatusWithShipMarker } from "../orders/order-ship-state";
import { buildStatusUpdateData } from "../orders/order-status-claim";
import { seedInlineReturn } from "../returns/testing/inline-return-seed";
import { InvoicesService } from "../invoices/invoices.service";
import { InvoicePdfService } from "../invoices/invoice-pdf.service";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { RouteFlowGateway } from "../gateways/routeflow.gateway";
import { NotificationsService } from "../notifications/notifications.service";
import { EmailService } from "../email/email.service";
import { SystemConfigService } from "../system-config/system-config.service";
import { RegulatedLedgerService } from "../regulated/regulated-ledger.service";
import { AuthorizationGuardService } from "../authorizations/authorization-guard.service";
import { CreditNotesService } from "../credit-notes/credit-notes.service";
import { ReturnsService } from "../returns/returns.service";
import { AuditService } from "../audit/audit.service";
import { MessagingService } from "../messaging/messaging.service";
import { StorageService } from "../storage/storage.service";
import { EntitlementsService } from "../billing/entitlements.service";
import { EntitlementAuthority } from "../billing/entitlement-authority.service";
import { FeatureConfigService } from "../billing/feature-config.service";
import { Logger } from "@nestjs/common";
import { OrdersService } from "../orders/orders.service";
import { INVOICE_EDIT_MOVES_STOCK_KEY } from "../invoices/invoice-led";
import { attachInvoicesNeedReview } from "../orders/order-invoices-review";
import { UpdateFromOrderService } from "../invoices/update-from-order";
import { DRAFT_NOT_RESTATED_MESSAGE } from "../invoices/invoice-partition";
import { CommissionEngineService } from "../sales-agents/commission-engine.service";
import { EstimatesService } from "../estimates/estimates.service";
import { NumberingService } from "../import/numbering.service";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { SellingRestrictionsService } from "../selling-restrictions/selling-restrictions.service";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN_SUFFIX = randomUUID().slice(0, 8);
let tenantSeq = 0;
function freshTenantSlug(label: string): string {
  tenantSeq += 1;
  return assertTestTenant(
    `qa-sa1101-${RUN_SUFFIX}-${tenantSeq}-${label}`,
    "stop-outcome-refused.db.spec.ts",
  );
}

describeDb("SA-1101 refused order — stop close outcomes, real Postgres", () => {
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let routesService: RoutesService;
  let invoicesService: InvoicesService;
  let returnsService: ReturnsService;
  const createdTenantIds: string[] = [];

  const mockGateway = {
    emitInvoiceUpdated: jest.fn(),
    emitOrderCreated: jest.fn(),
    emitOrderStatusChanged: jest.fn(),
    emitLowStock: jest.fn(),
    emitStopCompleted: jest.fn(),
    emitUrgentOrder: jest.fn(),
    emitRunUpdated: jest.fn(),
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
  const mockEntitlements = { hasFlag: jest.fn().mockResolvedValue(false) };
  const mockCommissionEngine = {
    syncInvoiceCommissionSafe: jest.fn().mockResolvedValue(undefined),
    syncOrderInvoices: jest.fn().mockResolvedValue(undefined),
    removeInvoiceCommission: jest.fn().mockResolvedValue(undefined),
  };

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        RoutesService,
        InvoicesService,
        {
          provide: SellingRestrictionsService,
          useValue: { assertLinesSellable: jest.fn().mockResolvedValue(undefined) },
        },
        EstimatesService,
        NumberingService,
        { provide: PrismaService, useValue: prisma },
        { provide: RouteFlowGateway, useValue: mockGateway },
        { provide: NotificationsService, useValue: { create: jest.fn(), notify: jest.fn() } },
        { provide: ConfigService, useValue: { get: jest.fn().mockReturnValue(undefined) } },
        {
          provide: FeatureConfigService,
          useValue: {
            get: jest.fn(),
            isEnabled: jest.fn(),
            getEffectiveMode: jest.fn().mockResolvedValue("unset"),
          },
        },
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
        {
          provide: EntitlementAuthority,
          inject: [EntitlementsService],
          useFactory: (e: { hasFlag?: (t: string, k: string) => Promise<boolean> }) => ({
            can: (t: string, k: string) => e.hasFlag?.(t, k) ?? Promise.resolve(false),
          }),
        },
        { provide: EntitlementsService, useValue: mockEntitlements },
        { provide: CommissionEngineService, useValue: mockCommissionEngine },
      ],
    }).compile();

    routesService = module.get(RoutesService);
    invoicesService = module.get(InvoicesService);

    // A-4: the REAL ReturnsService (real credit notes) over the same connected prisma, for the stock rows.
    let cnSeq = 0;
    const anyMethod = new Proxy(
      {},
      { get: (_t, prop) => (prop === "then" || typeof prop === "symbol" ? undefined : jest.fn()) },
    );
    const returnsModule = await Test.createTestingModule({
      providers: [
        CreditNotesService,
        ReturnsService,
        RegulatedLedgerService,
        CommissionEngineService,
        AuditService,
        { provide: PrismaService, useValue: prisma },
        { provide: EntitlementsService, useValue: { hasFlag: jest.fn().mockResolvedValue(false) } },
        { provide: RouteFlowGateway, useValue: anyMethod },
        {
          provide: NumberingService,
          useValue: {
            reserveNext: jest.fn().mockImplementation(async () => "CN-SA1101-" + ++cnSeq),
          },
        },
      ],
    }).compile();
    returnsService = returnsModule.get(ReturnsService);
  });

  afterAll(async () => {
    for (const tenantId of createdTenantIds) {
      // eslint-disable-next-line no-await-in-loop
      await cleanupTenant(tenantId).catch(() => {
        // Best-effort: a failed cleanup must never mask a test's own pass/fail result.
      });
    }
    await prisma?.$disconnect();
  });

  async function cleanupTenant(tenantId: string): Promise<void> {
    await prisma.auditLog.deleteMany({ where: { tenantId } }); // W-769: the over-reserved rows
    await prisma.advancePayment.deleteMany({ where: { tenantId } });
    await prisma.invoicePayment.deleteMany({ where: { invoice: { tenantId } } });
    await prisma.deliveryMutation.deleteMany({ where: { tenantId } });
    await prisma.returnItem.deleteMany({ where: { tenantId } });
    await prisma.return.deleteMany({ where: { tenantId } });
    await prisma.creditNoteItem.deleteMany({ where: { tenantId } });
    await prisma.creditNote.deleteMany({ where: { tenantId } });
    await prisma.stockMovement.deleteMany({ where: { tenantId } });
    await prisma.regulatedSalesLedger.deleteMany({ where: { tenantId } });
    await prisma.invoiceItem.deleteMany({ where: { tenantId } });
    await prisma.invoice.deleteMany({ where: { tenantId } });
    await prisma.orderItem.deleteMany({ where: { tenantId } });
    await prisma.order.deleteMany({ where: { tenantId } });
    await prisma.routeRunStop.deleteMany({ where: { tenantId } });
    await prisma.routeRun.deleteMany({ where: { tenantId } });
    await prisma.routeStop.deleteMany({ where: { tenantId } });
    await prisma.route.deleteMany({ where: { tenantId } });
    await prisma.product.deleteMany({ where: { tenantId } });
    await prisma.trackedCategory.deleteMany({ where: { tenantId } });
    await prisma.customer.deleteMany({ where: { tenantId } });
    await prisma.user.deleteMany({ where: { tenantId } });
    await prisma.tenant.delete({ where: { id: tenantId } });
  }
  type OrderSpec = { key: string; lines: Array<{ qty: number; price: number }> };

  /** A run stop carrying one OUT_FOR_DELIVERY order per spec, each with its DRAFT pending mirror. */
  async function seedStop(
    label: string,
    specs: OrderSpec[],
    runStatus: "IN_PROGRESS" | "SCHEDULED" = "IN_PROGRESS",
  ) {
    const slug = freshTenantSlug(label);
    const tenant = await prisma.tenant.create({ data: { slug, name: `SA1101 ${slug}` } });
    createdTenantIds.push(tenant.id);
    const tenantId = tenant.id;
    const idBase = `${tenantId}-${label}`;
    const user = await prisma.user.create({
      data: { email: `${idBase}@example.invalid`, username: idBase, role: "CUSTOMER", tenantId },
    });
    const customer = await prisma.customer.create({
      data: {
        userId: user.id,
        businessName: `SA1101 customer ${label}`,
        contactName: `SA1101 contact ${label}`,
        tenantId,
      },
    });
    const route = await prisma.route.create({ data: { name: `SA1101 route ${label}`, tenantId } });
    const routeStop = await prisma.routeStop.create({
      data: { routeId: route.id, customerId: customer.id, stopNumber: 1, tenantId },
    });
    const run = await prisma.routeRun.create({
      data: {
        routeId: route.id,
        status: runStatus,
        scheduledDate: new Date(),
        startedAt: runStatus === "IN_PROGRESS" ? new Date() : null,
        tenantId,
      },
    });
    const runStop = await prisma.routeRunStop.create({
      data: {
        routeRunId: run.id,
        routeStopId: routeStop.id,
        customerId: customer.id,
        stopNumber: 1,
        status: runStatus === "IN_PROGRESS" ? "IN_PROGRESS" : "PENDING",
        tenantId,
      },
    });
    const orders: Record<string, { id: string; lineIds: string[] }> = {};
    for (const spec of specs) {
      const total = spec.lines.reduce((s, l) => s + l.qty * l.price, 0);
      const order = await prisma.order.create({
        data: {
          customerId: customer.id,
          status: "OUT_FOR_DELIVERY",
          orderNumber: `SA1101-${RUN_SUFFIX}-${label}-${spec.key}`,
          routeRunId: run.id,
          routeRunStopId: runStop.id,
          subtotal: total,
          tax: 0,
          total,
          tenantId,
        },
      });
      const lineIds: string[] = [];
      for (const [i, l] of spec.lines.entries()) {
        const product = await prisma.product.create({
          data: {
            name: `SA1101 ${label} ${spec.key}${i}`,
            unit: "each",
            pricePerUnit: l.price,
            tenantId,
          },
        });
        const line = await prisma.orderItem.create({
          data: {
            orderId: order.id,
            productId: product.id,
            qty: l.qty,
            unitPrice: l.price,
            subtotal: l.qty * l.price,
            tenantId,
          },
        });
        lineIds.push(line.id);
      }
      await tenantCtx.run(tenantId, () => invoicesService.createInvoiceFromOrder(order.id));
      orders[spec.key] = { id: order.id, lineIds };
    }
    return { tenantId, userId: user.id, run, runStop, orders };
  }

  const OPERATOR = { sub: "sa1101-operator", role: "OPERATOR" } as never;
  const orderRow = (id: string) => prisma.order.findUniqueOrThrow({ where: { id } });
  const liveInvoiceTotal = async (orderId: string) =>
    (await prisma.invoice.findMany({ where: { orderId, status: { not: "VOID" } } })).reduce(
      (sum, i) => sum + Number(i.total),
      0,
    );
  const refuse = (id: string) => ({ orderItemId: id, type: "REFUSED", quantityDelivered: 0 });
  const deliver = (id: string, qty: number) => ({
    orderItemId: id,
    type: qty > 0 ? "DELIVERED" : "REFUSED",
    quantityDelivered: qty,
  });
  const noticeKinds = () => mockMessaging.notifyEvent.mock.calls.map(([event]) => event as string);

  type Seeded = Awaited<ReturnType<typeof seedStop>>;

  /** RO-8's steps, shared with RO-16: Deliver again -> the old run ends -> createRun sweeps the order -> start -> full close. */
  async function deliverAgainAndCloseInFull(s: Seeded, line: string, more: unknown[] = []) {
    const refused = await orderRow(s.orders.A.id);
    // Deliver again = the same call OrdersService.changeStatus ends in (REFUSED -> CONFIRMED), on the real row.
    await tenantCtx.run(s.tenantId, async () =>
      updateStatusWithShipMarker(
        { prisma },
        refused as never,
        { status: "CONFIRMED" as never },
        { sub: "sa1101-operator", role: "OPERATOR" } as never,
        buildStatusUpdateData(refused, "CONFIRMED" as never, { isDeliveredDemotion: false }),
      ),
    );
    const again = await orderRow(s.orders.A.id);
    expect({ status: again.status, run: again.routeRunId, stop: again.routeRunStopId }).toEqual({
      status: "CONFIRMED",
      run: null,
      stop: null,
    });

    // The old run is over; the office dispatches a new one, and the sweep must pick the order up.
    await prisma.routeRun.update({ where: { id: s.run.id }, data: { status: "COMPLETED" } });
    const route = await prisma.routeRun.findUniqueOrThrow({ where: { id: s.run.id } });
    const next: any = await tenantCtx.run(s.tenantId, () =>
      routesService.createRun(
        { routeId: route.routeId, scheduledDate: new Date().toISOString() } as never,
        OPERATOR,
      ),
    );
    const swept = await orderRow(s.orders.A.id);
    expect(swept.routeRunId).toBe(next.id);
    expect(swept.routeRunStopId).not.toBeNull();
    expect(swept.routeRunStopId).not.toBe(s.runStop.id);

    // Start the new run and close the new stop in full.
    await prisma.routeRun.update({
      where: { id: next.id },
      data: { status: "IN_PROGRESS", startedAt: new Date() },
    });
    await prisma.routeRunStop.update({
      where: { id: swept.routeRunStopId! },
      data: { status: "IN_PROGRESS" },
    });
    mockMessaging.notifyEvent.mockClear();
    const stockRowsBefore = await prisma.stockMovement.count({
      where: { product: { tenantId: s.tenantId } },
    });
    await tenantCtx.run(s.tenantId, () =>
      routesService.completeWithPayment(
        next.id,
        swept.routeRunStopId!,
        { deliveries: [deliver(line, 10), ...more] } as never,
        OPERATOR,
      ),
    );
    const done = await orderRow(s.orders.A.id);
    const item = await prisma.orderItem.findUniqueOrThrow({ where: { id: line } });
    expect(done.status).toBe("DELIVERED");
    expect(done.deliveredAt).not.toBeNull();
    expect(Number(item.deliveredQty)).toBe(10);
    expect(noticeKinds()).toEqual(["DELIVERED"]);
    // A close writes no stock row (SA-1098 row 20): the order's one booking stands.
    expect(await prisma.stockMovement.count({ where: { product: { tenantId: s.tenantId } } })).toBe(
      stockRowsBefore,
    );
  }

  // A-4: stock books the way create() leaves a live order (opened at 100, the order sold 10 -> 90).
  const START = 100;
  const SOLD = 10;
  const stockOf = async (productId: string) =>
    Number((await prisma.product.findUniqueOrThrow({ where: { id: productId } })).currentStock);
  async function bookStock(s: Seeded, lineId: string): Promise<string> {
    const item = await prisma.orderItem.findUniqueOrThrow({ where: { id: lineId } });
    const productId = item.productId!;
    await prisma.product.update({ where: { id: productId }, data: { currentStock: START - SOLD } });
    const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000);
    await prisma.stockMovement.createMany({
      data: [
        {
          tenantId: s.tenantId,
          productId,
          type: "ADJUSTMENT",
          quantity: START,
          stockAfter: START,
          notes: "OPENING",
          effectiveAt: at(60),
          createdAt: at(60),
        },
        {
          tenantId: s.tenantId,
          productId,
          type: "SALE",
          quantity: -SOLD,
          stockAfter: START - SOLD,
          notes: "CREATE",
          reference: item.orderId,
          effectiveAt: at(30),
          createdAt: at(30),
        },
      ],
    });
    return productId;
  }
  const staffJwt = (s: Seeded) =>
    ({ sub: s.userId, role: "OPERATOR", tenantId: s.tenantId }) as never;
  const staffReturn = (s: Seeded, productId: string, lineId: string, qty: number) =>
    tenantCtx.run(s.tenantId, () =>
      returnsService.create(
        {
          orderId: s.orders.A.id,
          reason: "CUSTOMER_REFUSED",
          items: [{ productId, orderItemId: lineId, qty }],
        } as any,
        s.userId,
        "OPERATOR",
      ),
    ) as Promise<{ id: string }>;
  /** A staff return of qty, approved and received with restock. */
  async function receivedReturn(s: Seeded, productId: string, lineId: string, qty: number) {
    const ret = await staffReturn(s, productId, lineId, qty);
    await tenantCtx.run(s.tenantId, () => returnsService.approve(ret.id));
    await tenantCtx.run(s.tenantId, () =>
      returnsService.receive(ret.id, s.userId, { restock: true }),
    );
    return ret.id;
  }
  const refuseTheStop = (s: Seeded, line: string) =>
    tenantCtx.run(s.tenantId, () =>
      routesService.completeWithPayment(
        s.run.id,
        s.runStop.id,
        { deliveries: [refuse(line)] } as never,
        OPERATOR,
      ),
    );
  const undoTheStop = (s: Seeded) =>
    tenantCtx.run(s.tenantId, () => routesService.reopenStop(s.run.id, s.runStop.id, OPERATOR));
  const mutationRows = (s: Seeded) =>
    prisma.deliveryMutation.count({ where: { routeRunStopId: s.runStop.id } });
  // W-2757: goods 100, an unlisted "Acme Setup" 30 and a typed fee 15 on the draft, everything refused at the door.
  // A refused visit leaves that draft as it was (145), so every later edit reads the whole order (R-4512).
  async function refusedWithCharge(tag: string) {
    const s = await seedStop(tag, [{ key: "A", lines: [{ qty: 10, price: 10 }] }]);
    const { id: orderId, lineIds } = s.orders.A;
    const invoice = await prisma.invoice.findFirstOrThrow({ where: { orderId } });
    const setup = await prisma.orderItem.create({
      data: {
        tenantId: s.tenantId,
        orderId,
        name: "Acme Setup",
        qty: 1,
        unitPrice: 30,
        subtotal: 30,
        invoicedQty: 1,
      },
    });
    for (const row of [
      { description: "Acme Setup", unitPrice: 30, orderItemId: setup.id, priceType: "MANUAL" },
      { description: "Delivery fee", unitPrice: 15 },
    ])
      await prisma.invoiceItem.create({
        data: {
          tenantId: s.tenantId,
          invoiceId: invoice.id,
          qty: 1,
          taxRate: 0,
          subtotal: row.unitPrice,
          ...row,
        } as any,
      });
    await prisma.order.update({ where: { id: orderId }, data: { subtotal: 130, total: 130 } });
    await prisma.invoice.update({ where: { id: invoice.id }, data: { subtotal: 145, total: 145 } });
    await tenantCtx.run(s.tenantId, () =>
      routesService.completeWithPayment(
        s.run.id,
        s.runStop.id,
        { deliveries: [refuse(lineIds[0]), refuse(setup.id)] } as never,
        OPERATOR,
      ),
    );
    expect(await liveInvoiceTotal(orderId)).toBe(145);
    return { s, orderId, lineId: lineIds[0], setupId: setup.id, invoiceId: invoice.id };
  }

  /** The real staff order edit, with the invoice-led switch as given. */
  async function staffEdit(s: Seeded, orderId: string, dto: object, led: boolean) {
    const featureConfig = { getEffectiveMode: async () => (led ? "on" : "off") };
    const orders = Object.assign(Object.create(OrdersService.prototype), {
      prisma,
      featureConfig,
      tenantCtx,
      invoicesService,
      gateway: mockGateway,
      systemConfig: mockSystemConfig,
      entitlements: mockEntitlements,
      sellingRestrictions: {
        getPolicy: async () => ({ enabled: false, addressPrecedence: "BILLING_FIRST" }),
        assertLinesSellable: async () => undefined,
      },
      authGuard: { assertAuthorizedOrThrow: async () => undefined },
      promotionsService: { activeForCatalog: async () => [] },
      logger: new Logger("w2757-orders"),
      inlineReturns: {},
      creditNotes: {
        ...mockCreditNotes,
        previewOrderCreditRelease: async () => [],
        releaseOrderCreditsInTx: async () => undefined,
      },
      notifications: { sendToCustomer: jest.fn(), sendToUser: jest.fn().mockResolvedValue(1) },
      messaging: mockMessaging,
      oversellReader: { read: async () => false },
    }) as OrdersService;
    if (led)
      await prisma.tenantFeatureConfig.createMany({
        data: {
          tenantId: s.tenantId,
          featureKey: INVOICE_EDIT_MOVES_STOCK_KEY,
          mode: "on",
          reason: "w2757 pin",
        },
        skipDuplicates: true,
      });
    const invoicesLed = invoicesService as any;
    const was = invoicesLed.featureConfig;
    invoicesLed.featureConfig = featureConfig;
    try {
      await tenantCtx.run(s.tenantId, () =>
        orders.updateOrderItems(orderId, dto as never, staffJwt(s)),
      );
    } finally {
      invoicesLed.featureConfig = was;
    }
  }

  describe.each([
    ["switch off", false],
    ["switch on", true],
  ])("W-2757: everything refused, then a staff edit, %s", (_label, led) => {
    // W-2900: a save leaves the bill as the visit left it (the goods on this draft are W-3521), and the fee stays (W-2757)
    it.each([
      ["12 pieces", "qty", 145],
      ["shipping 7", "ship", 152],
      ["a new unlisted line", "line", 145],
      ["the whole list again", "list", 145],
    ])("saves: %s", async (_l, kind, total) => {
      const w = await refusedWithCharge(`w2757e${kind}${led ? "1" : "0"}`);
      const dto = {
        qty: { replaceAll: false, items: [{ id: w.lineId, qty: 12 }] },
        ship: { replaceAll: false, items: [], shippingFee: 7 },
        line: { replaceAll: false, items: [{ name: "Acme Extra", qty: 1, unitPrice: 20 }] },
        list: {
          replaceAll: false,
          items: [
            { id: w.lineId, qty: 10 },
            { id: w.setupId, qty: 1 },
          ],
        },
      }[kind as "qty" | "ship" | "line" | "list"];
      await staffEdit(w.s, w.orderId, dto, led);
      expect(await liveInvoiceTotal(w.orderId)).toBe(total);
      await staffEdit(w.s, w.orderId, { ...dto, items: [], replaceAll: false }, led); // the same page saved again
      expect(await liveInvoiceTotal(w.orderId)).toBe(total);
    });
  });

  it("W-2757: everything refused, the fee raised to 20, then Deliver again and a full visit", async () => {
    const w = await refusedWithCharge("w2757f");
    const rows = await prisma.invoiceItem.findMany({ where: { invoiceId: w.invoiceId } });
    await tenantCtx.run(w.s.tenantId, () =>
      invoicesService.update(w.invoiceId, {
        items: rows.map((r) => ({
          id: r.id,
          productId: r.productId ?? undefined,
          description: r.description,
          qty: Number(r.qty),
          unitPrice: r.description === "Delivery fee" ? 20 : Number(r.unitPrice),
          taxRate: Number(r.taxRate),
        })),
      } as never),
    );
    const cancelled = await prisma.orderItem.count({
      where: { orderId: w.orderId, status: "CANCELLED" },
    });
    expect(cancelled).toBe(0);
    await deliverAgainAndCloseInFull(w.s, w.lineId, [deliver(w.setupId, 1)]);
    expect(await liveInvoiceTotal(w.orderId)).toBe(150);
  });

  // W-2757: the same refused sale, delivered again and closed in full; and after Undo first.
  it.each(["Deliver again", "Undo"])(
    "W-2757: after a refused visit, %s then a full visit bills goods, unlisted line and fee",
    async (way) => {
      const w = await refusedWithCharge(`w2757a${way[0]}`);
      if (way === "Undo") {
        await undoTheStop(w.s);
        await tenantCtx.run(w.s.tenantId, () =>
          routesService.completeWithPayment(
            w.s.run.id,
            w.s.runStop.id,
            { deliveries: [deliver(w.lineId, 10), deliver(w.setupId, 1)] } as never,
            OPERATOR,
          ),
        );
      } else {
        await deliverAgainAndCloseInFull(w.s, w.lineId, [deliver(w.setupId, 1)]);
      }
      expect(await liveInvoiceTotal(w.orderId)).toBe(145);
    },
  );

  it.each([
    [true, "waits"],
    [true, "is billed by hand"],
    [true, "is billed by hand and sent"],
    [false, "waits"],
    [false, "is billed by hand"],
    [false, "is billed by hand and sent"],
  ])(
    "W-2900: everything refused, a note, a charge and a new line, then Deliver again bills each once (invoice-first: %s, the new line %s)",
    async (led, way) => {
      const byHand = way !== "waits";
      const s = await seedStop(`w2900${led ? "1" : "0"}${way.length}`, [
        { key: "A", lines: [{ qty: SOLD, price: 10 }] },
      ]);
      const { id: orderId, lineIds } = s.orders.A;
      const productId = await bookStock(s, lineIds[0]);
      const { id: invoiceId } = await prisma.invoice.findFirstOrThrow({ where: { orderId } });
      const now = async () => [
        await liveInvoiceTotal(orderId),
        Number((await orderRow(orderId)).total),
        await stockOf(productId),
      ];
      const service = invoicesService as any;
      const was = service.featureConfig;
      service.featureConfig = { getEffectiveMode: async () => (led ? "on" : "off") };
      try {
        await refuseTheStop(s, lineIds[0]);
        const note = (orderNotes: string) =>
          staffEdit(
            s,
            orderId,
            { replaceAll: false, items: [], orderNotes, ackSentRevert: true },
            led,
          );
        await note("call first");
        expect(await now()).toEqual([0, 100, START - SOLD]);
        const extra = { name: "Acme Extra", qty: 1, unitPrice: 20 };
        await staffEdit(s, orderId, { replaceAll: false, items: [extra] }, led);
        expect(await now()).toEqual([0, 120, START - SOLD]);
        const items = [{ description: "Acme Charge", qty: 1, unitPrice: 15, taxRate: 0 }];
        await tenantCtx.run(s.tenantId, () =>
          invoicesService.update(invoiceId, { items } as never),
        );
        expect(await now()).toEqual([15, 120, START - SOLD]);
        const added = await prisma.orderItem.findFirstOrThrow({
          where: { orderId, name: extra.name },
        });
        if (byHand) {
          const rest = { items: [{ orderItemId: added.id, qty: 1 }] };
          const made: any = await tenantCtx.run(s.tenantId, () =>
            invoicesService.createPartialFromOrder(orderId, rest as never),
          );
          const { id } = made.invoice ?? made;
          if (way.endsWith("sent"))
            await prisma.invoice.update({
              where: { id },
              data: { status: "SENT", sentAt: new Date() },
            });
          for (const text of ["ring twice", "ring twice", "back door"]) {
            await note(text);
            expect(await now()).toEqual([35, 120, START - SOLD]);
            const own = await prisma.invoice.findUniqueOrThrow({ where: { id } });
            expect(Number(own.total)).toBe(20);
          }
        }
        await deliverAgainAndCloseInFull(s, lineIds[0], [deliver(added.id, 1)]);
        expect(await now()).toEqual([135, 120, START - SOLD]);
      } finally {
        service.featureConfig = was;
      }
    },
    120_000,
  );

  // W-2900: the refused visit emptied the draft, so the charge on it stands for no order line.
  it("W-2900: refused with an unlisted line, a charge typed after it, then Deliver again bills goods, line and charge", async () => {
    const s = await seedStop("w2900c", [{ key: "A", lines: [{ qty: SOLD, price: 10 }] }]);
    const { id: orderId, lineIds } = s.orders.A;
    const { id: invoiceId } = await prisma.invoice.findFirstOrThrow({ where: { orderId } });
    const extra = { name: "Acme Extra", qty: 1, unitPrice: 20 };
    await staffEdit(s, orderId, { replaceAll: false, items: [extra] }, false);
    const added = await prisma.orderItem.findFirstOrThrow({ where: { orderId, name: extra.name } });
    const deliveries = [refuse(lineIds[0]), refuse(added.id)];
    await tenantCtx.run(s.tenantId, () =>
      routesService.completeWithPayment(s.run.id, s.runStop.id, { deliveries } as never, OPERATOR),
    );
    const items = [{ description: "Acme Charge", qty: 1, unitPrice: 15, taxRate: 0 }];
    await tenantCtx.run(s.tenantId, () => invoicesService.update(invoiceId, { items } as never));
    expect(await liveInvoiceTotal(orderId)).toBe(15);
    await deliverAgainAndCloseInFull(s, lineIds[0], [deliver(added.id, 1)]);
    expect(await liveInvoiceTotal(orderId)).toBe(135);
  });

  describe.each([
    ["switch off", false],
    ["switch on", true],
  ])("W-2900: a refused order's bill, then saves of it, %s", (_label, led) => {
    let was: unknown;
    beforeAll(() => {
      was = (invoicesService as any).featureConfig;
      (invoicesService as any).featureConfig = {
        getEffectiveMode: async () => (led ? "on" : "off"),
      };
    });
    afterAll(() => {
      (invoicesService as any).featureConfig = was;
    });
    const tag = (k: string) => `w29${k}${led ? "1" : "0"}`;
    const notes = async (s: Seeded, orderId: string, bill: number) => {
      for (const orderNotes of ["one", "one", "two"]) {
        const dto = { replaceAll: false, items: [], orderNotes, ackSentRevert: true };
        await staffEdit(s, orderId, dto, led);
        expect(await liveInvoiceTotal(orderId)).toBe(bill);
      }
    };
    const visit = (s: Seeded, deliveries: unknown[]) =>
      tenantCtx.run(s.tenantId, () =>
        routesService.completeWithPayment(
          s.run.id,
          s.runStop.id,
          { deliveries } as never,
          OPERATOR,
        ),
      );
    const typed = (s: Seeded, id: string, row: object) =>
      tenantCtx.run(s.tenantId, () =>
        invoicesService.update(id, { items: [{ taxRate: 0, ...row }] } as never),
      );

    /** The 30.00 line on a second draft, the 100.00 on the first. */
    const onTwoDrafts = async (s: Seeded, orderId: string, line: string) => {
      const first = await prisma.invoice.findFirstOrThrow({ where: { orderId } });
      const second = await prisma.invoice.create({
        data: {
          tenantId: s.tenantId,
          customerId: first.customerId,
          orderId,
          invoiceNumber: `${first.invoiceNumber}-R1`,
          status: "DRAFT",
          subtotal: 30,
          total: 30,
        },
      });
      await prisma.invoiceItem.updateMany({
        where: { orderItemId: line },
        data: { invoiceId: second.id },
      });
      await prisma.invoice.update({
        where: { id: first.id },
        data: { subtotal: 100, total: 100 },
      });
    };

    it.each([3, 10])(
      "%s pieces typed on the invoice stay billed; the next visit bills all 10 once",
      async (qty) => {
        const s = await seedStop(tag(`t${qty}`), [{ key: "A", lines: [{ qty: SOLD, price: 10 }] }]);
        const { id: orderId, lineIds } = s.orders.A;
        const productId = await bookStock(s, lineIds[0]);
        const { id } = await prisma.invoice.findFirstOrThrow({ where: { orderId } });
        await refuseTheStop(s, lineIds[0]);
        await typed(s, id, { productId, description: "goods", qty, unitPrice: 10 });
        await notes(s, orderId, qty * 10);
        await deliverAgainAndCloseInFull(s, lineIds[0]);
        expect(await liveInvoiceTotal(orderId)).toBe(100);
      },
    );

    it("an invoice sent before the visit keeps its 100.00", async () => {
      const s = await seedStop(tag("s"), [{ key: "A", lines: [{ qty: SOLD, price: 10 }] }]);
      const { id: orderId, lineIds } = s.orders.A;
      await prisma.invoice.updateMany({
        where: { orderId },
        data: { status: "SENT", sentAt: new Date() },
      });
      await refuseTheStop(s, lineIds[0]);
      await notes(s, orderId, 100);
      await deliverAgainAndCloseInFull(s, lineIds[0]);
      expect(await liveInvoiceTotal(orderId)).toBe(100);
    });

    it.each(["a sent invoice", "two drafts"])(
      "%s billed in full: the whole list saved without line ids keeps its 130.00",
      async (kind) => {
        const lines = [
          { qty: SOLD, price: 10 },
          { qty: 1, price: 30 },
        ];
        const sent = kind === "a sent invoice";
        const s = await seedStop(tag(sent ? "ws" : "wd"), [{ key: "A", lines }]);
        const { id: orderId, lineIds } = s.orders.A;
        if (sent) {
          await prisma.invoice.updateMany({
            where: { orderId },
            data: { status: "SENT", sentAt: new Date() },
          });
          await visit(s, lineIds.map(refuse));
        } else {
          await onTwoDrafts(s, orderId, lineIds[1]);
          // refused while its drafts stayed as they were
          await prisma.order.update({ where: { id: orderId }, data: { status: "REFUSED" } });
        }
        const items = (await prisma.orderItem.findMany({ where: { orderId } })).map((l) => ({
          productId: l.productId,
          qty: Number(l.qty),
          unitPrice: Number(l.unitPrice),
        }));
        await staffEdit(s, orderId, { replaceAll: true, items, ackSentRevert: true }, led);
        expect(await liveInvoiceTotal(orderId)).toBe(130);
        await notes(s, orderId, 130);
      },
    );

    it("an unlisted line, a charge typed after the refusal, then Undo and a full visit: 135.00", async () => {
      const s = await seedStop(tag("u"), [{ key: "A", lines: [{ qty: SOLD, price: 10 }] }]);
      const { id: orderId, lineIds } = s.orders.A;
      const { id } = await prisma.invoice.findFirstOrThrow({ where: { orderId } });
      const extra = { name: "Acme Extra", qty: 1, unitPrice: 20 };
      await staffEdit(s, orderId, { replaceAll: false, items: [extra] }, led);
      const added = await prisma.orderItem.findFirstOrThrow({
        where: { orderId, name: extra.name },
      });
      await visit(s, [refuse(lineIds[0]), refuse(added.id)]);
      await typed(s, id, { description: "Acme Charge", qty: 1, unitPrice: 15 });
      await notes(s, orderId, 15);
      await undoTheStop(s);
      await prisma.routeRunStop.update({
        where: { id: s.runStop.id },
        data: { status: "IN_PROGRESS" },
      });
      await visit(s, [deliver(lineIds[0], SOLD), deliver(added.id, 1)]);
      expect(await liveInvoiceTotal(orderId)).toBe(135);
    });

    // One draft bills the goods (100.00) and a line whose category asks for an invoice of its own (30.00); all refused.
    const charge = (s: Seeded, id: string) =>
      typed(s, id, { description: "Acme Charge", qty: 1, unitPrice: 15 });
    const send = (_s: Seeded, id: string) =>
      prisma.invoice.update({ where: { id }, data: { status: "SENT", sentAt: new Date() } });
    it.each([
      ["another unlisted line in its place", false, true],
      ["another unlisted line in its place", false, false],
      ["the whole list written anew", true, true],
      ["the whole list written anew", true, false],
    ])(
      "the refused lines are gone, %s (%s), a typed charge, a note first: %s; the next visit bills all of it once",
      async (_n, anew, note) => {
        const s = await seedStop(tag(`r${+anew}${+note}`), [
          {
            key: "A",
            lines: [...(anew ? [{ qty: SOLD, price: 5 }] : []), { qty: SOLD, price: 2 }],
          },
        ]);
        const { id: orderId, lineIds } = s.orders.A;
        const { id } = await prisma.invoice.findFirstOrThrow({ where: { orderId } });
        // the 20.00 line is an unlisted one
        const unlisted = lineIds[lineIds.length - 1];
        await prisma.orderItem.update({
          where: { id: unlisted },
          data: { productId: null, name: "Acme Setup" },
        });
        await prisma.invoiceItem.updateMany({
          where: { orderItemId: unlisted },
          data: { productId: null, description: "Acme Setup" },
        });
        const lines = () =>
          prisma.orderItem.findMany({ where: { orderId, status: { not: "CANCELLED" } } });
        const was = await lines();
        await visit(
          s,
          was.map((l) => refuse(l.id)),
        );
        const other = { name: "Acme Other", qty: SOLD, unitPrice: 3 };
        await staffEdit(
          s,
          orderId,
          anew
            ? {
                replaceAll: true,
                items: was.map((l) => ({
                  ...(l.productId ? { productId: l.productId } : { name: l.name }),
                  qty: SOLD,
                  unitPrice: Number(l.unitPrice),
                })),
              }
            : { replaceAll: false, items: [other, { id: was[0].id, action: "DELETE" }] },
          led,
        );
        await charge(s, id);
        if (note) await notes(s, orderId, 15);
        const [first, ...rest] = await lines();
        await deliverAgainAndCloseInFull(
          s,
          first.id,
          rest.map((l) => deliver(l.id, SOLD)),
        );
        expect(await liveInvoiceTotal(orderId)).toBe(anew ? 85 : 45);
      },
    );
    /** A second invoice of the order that is void, or a draft deleted since. */
    const another = async (s: Seeded, id: string, status: "VOID" | "DRAFT") => {
      const { invoiceNumber, customerId, orderId } = await prisma.invoice.findUniqueOrThrow({
        where: { id },
      });
      const more = { tenantId: s.tenantId, customerId, orderId, status, subtotal: 0, total: 0 };
      const made = await prisma.invoice.create({
        data: { ...more, invoiceNumber: `${invoiceNumber}-R1` },
      });
      if (status === "DRAFT")
        await tenantCtx.run(s.tenantId, () => invoicesService.deleteInvoice(made.id));
    };
    const undoNow = async (s: Seeded) => {
      await undoTheStop(s);
      const data = { status: "IN_PROGRESS" as const };
      await prisma.routeRunStop.update({ where: { id: s.runStop.id }, data });
    };
    type Road = "order edit" | "part invoice" | "first visit, undone";
    /** Adds the 30.00 line beside the goods and returns its id: only the order edit puts it on the goods' draft. */
    const otherGroup = async (s: Seeded, road: Road) => {
      const { tenantId } = s;
      const { id: orderId, lineIds } = s.orders.A;
      const name = `Acme Tracked ${tenantId}`;
      const { id: trackedCategoryId } = await prisma.trackedCategory.create({
        data: { tenantId, name, invoiceTreatment: "SEPARATE_INVOICE" },
      });
      const { id: productId } = await prisma.product.create({
        data: { tenantId, name, unit: "each", pricePerUnit: 30, trackedCategoryId },
      });
      if (road === "order edit") {
        const items = [{ productId, qty: 1, unitPrice: 30 }];
        await staffEdit(s, orderId, { replaceAll: false, items }, led);
        return (await prisma.orderItem.findFirstOrThrow({ where: { orderId, productId } })).id;
      }
      // not invoiced yet: the seed's invoice goes, the line stands on the order
      await prisma.invoiceItem.deleteMany({ where: { invoice: { orderId } } });
      await prisma.invoice.deleteMany({ where: { orderId } });
      await prisma.orderItem.updateMany({ where: { orderId }, data: { invoicedQty: 0 } });
      const line = { tenantId, orderId, productId, trackedCategoryId, qty: 1 };
      const { id } = await prisma.orderItem.create({
        data: { ...line, unitPrice: 30, subtotal: 30 },
      });
      await prisma.order.update({ where: { id: orderId }, data: { subtotal: 130, total: 130 } });
      if (road === "part invoice") {
        const part = { items: [{ orderItemId: lineIds[0], qty: SOLD }] };
        await tenantCtx.run(tenantId, () =>
          invoicesService.createPartialFromOrder(orderId, part as never),
        );
      } else {
        await visit(s, [deliver(lineIds[0], SOLD), refuse(id)]);
        await undoNow(s);
      }
      expect(await liveInvoiceTotal(orderId)).toBe(100);
      return id;
    };
    type Step = (s: Seeded, invoiceId: string) => Promise<unknown>;
    interface Case {
      road?: Road;
      carrier?: boolean;
      /** What the first visit brings, goods then the other group; nothing when left out. */
      first?: number[];
      steps?: Step[];
      way: "again" | "undo";
      came?: number[];
      bill: number;
      /** "Part of what was delivered isn't on an invoice": one row a visit. */
      sign?: boolean;
    }
    it.each<[string, Case]>([
      ["Deliver again", { way: "again", bill: 130 }],
      ["Undo", { way: "undo", bill: 130 }],
      ["Undo, only the goods come", { way: "undo", came: [SOLD, 0], bill: 100 }],
      ["Undo, only the other group comes", { way: "undo", came: [0, 1], bill: 30 }],
      ["a typed charge, Deliver again", { steps: [charge], way: "again", bill: 145 }],
      ["a typed charge, sent, Deliver again", { steps: [charge, send], way: "again", bill: 15 }],
      [
        "a void invoice too, Deliver again",
        { steps: [(s, id) => another(s, id, "VOID")], way: "again", bill: 0, sign: true },
      ],
      [
        "a deleted draft too, Deliver again",
        { steps: [(s, id) => another(s, id, "DRAFT")], way: "again", bill: 0, sign: true },
      ],
      // a run never picks a carrier order up; one a driver made at the stop can stand there
      ["a carrier order billed at shipment, Undo", { carrier: true, way: "undo", bill: 130 }],
      ["only the other group refused, Undo", { first: [SOLD, 0], way: "undo", bill: 130 }],
      // as before W-2900: nothing stored shows that this draft billed the goods too
      ["only the goods refused, Undo", { first: [0, 1], way: "undo", bill: 30, sign: true }],
      // the only invoice never billed the other group: the regulated sale stays off it, with the sign
      [
        "a part invoice of the goods, Deliver again",
        { road: "part invoice", way: "again", bill: 100, sign: true },
      ],
      [
        "a part invoice of the goods, Undo",
        { road: "part invoice", way: "undo", bill: 100, sign: true },
      ],
      [
        "a first visit undone, Deliver again",
        { road: "first visit, undone", way: "again", bill: 100, sign: true },
      ],
      [
        "a first visit undone, Undo",
        { road: "first visit, undone", way: "undo", bill: 100, sign: true },
      ],
    ])("two invoice groups, one draft, a refused visit: %s", async (name, c) => {
      const service = invoicesService as any;
      const { ledger, featureConfig } = service;
      service.ledger = new RegulatedLedgerService(prisma);
      try {
        const s = await seedStop(tag(`g${name.replace(/\W/g, "").toLowerCase()}`), [
          { key: "A", lines: [{ qty: SOLD, price: 10 }] },
        ]);
        const { id: orderId, lineIds } = s.orders.A;
        const goods = lineIds[0];
        const other = await otherGroup(s, c.road ?? "order edit");
        const { id } = await prisma.invoice.findFirstOrThrow({ where: { orderId } });
        if (c.carrier) {
          const data = { fulfillPath: "SHIP" as const, shippedAt: new Date() };
          await prisma.order.update({ where: { id: orderId }, data });
          service.featureConfig = {
            getEffectiveMode: async (t: string, key: string) =>
              key === "fulfilment_model" ? "ship" : featureConfig.getEffectiveMode(t, key),
          };
        }
        const [a, b] = c.first ?? [0, 0];
        await visit(s, [deliver(goods, a), deliver(other, b)]);
        await notes(s, orderId, a * 10 + b * 30);
        for (const step of c.steps ?? []) await step(s, id);
        const came = c.came ?? [SOLD, 1];
        if (c.way === "undo") {
          await undoNow(s);
          await visit(s, [deliver(goods, came[0]), deliver(other, came[1])]);
        } else await deliverAgainAndCloseInFull(s, goods, [deliver(other, came[1])]);
        expect(await liveInvoiceTotal(orderId)).toBe(c.bill);
        const review = { entityId: orderId, action: "ORDER_INVOICES_NEED_REVIEW" };
        expect((await prisma.auditLog.count({ where: review })) > 0).toBe(!!c.sign);
        // the regulated sale is on record exactly when an invoice bills it
        const sold = await prisma.regulatedSalesLedger.aggregate({
          where: { orderId },
          _sum: { qty: true },
        });
        const billed = await prisma.invoiceItem.count({ where: { orderItemId: other } });
        expect(Number(sold._sum.qty ?? 0)).toBe(billed);
      } finally {
        Object.assign(service, { ledger, featureConfig });
      }
    });

    it("goods on two drafts, all refused: nothing billed, then the next visit bills 130.00 once", async () => {
      const lines = [
        { qty: SOLD, price: 10 },
        { qty: 1, price: 30 },
      ];
      const s = await seedStop(tag("d"), [{ key: "A", lines }]);
      const { id: orderId, lineIds } = s.orders.A;
      await onTwoDrafts(s, orderId, lineIds[1]);
      await visit(s, lineIds.map(refuse));
      await notes(s, orderId, 0);
      await deliverAgainAndCloseInFull(s, lineIds[0], [deliver(lineIds[1], 1)]);
      expect(await liveInvoiceTotal(orderId)).toBe(130);
    });
  });

  // W-2757: a boxed line a credit memo cites, plus a typed charge: the short visit closes and the draft is left alone.
  it("W-2757: a cited boxed line beside a typed charge: the stop closes, the draft stays", async () => {
    const s = await seedStop("w2757c", [{ key: "A", lines: [{ qty: 10, price: 10 }] }]);
    const { id: orderId, lineIds } = s.orders.A;
    const [line] = lineIds;
    await prisma.orderItem.update({
      where: { id: line },
      data: { boxes: 0, pieces: 10, unitsPerBox: 12 },
    });
    const item = await prisma.invoiceItem.findFirstOrThrow({ where: { orderItemId: line } });
    await prisma.invoiceItem.update({ where: { id: item.id }, data: { unitsPerBox: 12 } });
    const invoice = await prisma.invoice.findFirstOrThrow({ where: { id: item.invoiceId } });
    await prisma.invoiceItem.create({
      data: {
        tenantId: s.tenantId,
        invoiceId: invoice.id,
        description: "Delivery fee",
        qty: 1,
        unitPrice: 15,
        subtotal: 15,
        taxRate: 0,
      },
    });
    await prisma.invoice.update({ where: { id: invoice.id }, data: { subtotal: 115, total: 115 } });
    const memo = await prisma.creditNote.create({
      data: {
        tenantId: s.tenantId,
        customerId: invoice.customerId,
        invoiceId: invoice.id,
        creditNoteNumber: `CM-w2757c-${s.tenantId.slice(0, 8)}`,
        amount: 10,
      },
    });
    await prisma.creditNoteItem.create({
      data: {
        tenantId: s.tenantId,
        creditNoteId: memo.id,
        invoiceItemId: item.id,
        amount: 10,
        qty: 1,
      },
    });
    await tenantCtx.run(s.tenantId, () =>
      routesService.completeWithPayment(
        s.run.id,
        s.runStop.id,
        { deliveries: [deliver(line, 6)] } as never,
        OPERATOR,
      ),
    );
    const stop = await prisma.routeRunStop.findUniqueOrThrow({ where: { id: s.runStop.id } });
    expect(stop.status).toBe("COMPLETED");
    expect(await liveInvoiceTotal(orderId)).toBe(115);
  });

  // W-2757: a deadlock inside the draft rebuild must reach the route's retry, not be taken for "leave the draft".
  it("W-2757: a 40P01 once inside the rebuild is retried: the short visit bills 75", async () => {
    const s = await seedStop("w2757d", [{ key: "A", lines: [{ qty: 10, price: 10 }] }]);
    const { id: orderId, lineIds } = s.orders.A;
    const invoice = await prisma.invoice.findFirstOrThrow({ where: { orderId } });
    await prisma.invoiceItem.create({
      data: {
        tenantId: s.tenantId,
        invoiceId: invoice.id,
        description: "Delivery fee",
        qty: 1,
        unitPrice: 15,
        subtotal: 15,
        taxRate: 0,
      },
    });
    await prisma.invoice.update({ where: { id: invoice.id }, data: { subtotal: 115, total: 115 } });
    const target = invoicesService as any;
    const real = target.rebuildSiblingDrafts.bind(target);
    const spy = jest
      .spyOn(target, "rebuildSiblingDrafts")
      .mockImplementationOnce(async (...args: any[]) => {
        await args[3].$executeRawUnsafe(
          "DO $$ BEGIN RAISE EXCEPTION 'deadlock' USING ERRCODE = '40P01'; END $$",
        );
      })
      .mockImplementation((...args: unknown[]) => real(...args));
    try {
      await tenantCtx.run(s.tenantId, () =>
        routesService.completeWithPayment(
          s.run.id,
          s.runStop.id,
          { deliveries: [deliver(lineIds[0], 6)] } as never,
          OPERATOR,
        ),
      );
      expect(spy.mock.calls.length).toBeGreaterThan(1);
    } finally {
      spy.mockRestore();
    }
    expect(await liveInvoiceTotal(orderId)).toBe(75);
  });

  // W-2757: two hand-split drafts and a refused line: both drafts are left, the office is told what puts it right.
  it.each(["Update from order", "Undo"])(
    "W-2757: a draft left over-billed is flagged, and %s clears it",
    async (way) => {
      const s = await seedStop(`w2757h${way[1]}`, [
        {
          key: "A",
          lines: [
            { qty: 10, price: 10 },
            { qty: 1, price: 30 },
          ],
        },
      ]);
      const { id: orderId, lineIds } = s.orders.A;
      const first = await prisma.invoice.findFirstOrThrow({ where: { orderId } });
      const second = await prisma.invoice.create({
        data: {
          tenantId: s.tenantId,
          customerId: first.customerId,
          orderId,
          invoiceNumber: `INV-H-${s.tenantId.slice(0, 8)}`,
          status: "DRAFT",
          subtotal: 45,
          total: 45,
        },
      });
      await prisma.invoiceItem.updateMany({
        where: { orderItemId: lineIds[1] },
        data: { invoiceId: second.id },
      });
      await prisma.invoiceItem.create({
        data: {
          tenantId: s.tenantId,
          invoiceId: second.id,
          description: "Delivery fee",
          qty: 1,
          unitPrice: 15,
          subtotal: 15,
          taxRate: 0,
        },
      });
      await prisma.invoice.update({
        where: { id: first.id },
        data: { subtotal: 100, total: 100 },
      });
      const flag = async () => {
        const order: any = await orderRow(orderId);
        await tenantCtx.run(s.tenantId, () =>
          attachInvoicesNeedReview(prisma.forTenant() as any, order, { role: "OPERATOR" } as any),
        );
        return order.invoicesNeedReview;
      };
      await tenantCtx.run(s.tenantId, () =>
        routesService.completeWithPayment(
          s.run.id,
          s.runStop.id,
          { deliveries: [deliver(lineIds[0], 6), refuse(lineIds[1])] } as never,
          OPERATOR,
        ),
      );
      expect(await liveInvoiceTotal(orderId)).toBe(145);
      expect((await flag())?.reason).toBe(DRAFT_NOT_RESTATED_MESSAGE);

      if (way === "Undo") {
        await undoTheStop(s);
      } else {
        const fromOrder = new UpdateFromOrderService(prisma, invoicesService);
        for (const id of [first.id, second.id]) {
          await tenantCtx.run(s.tenantId, async () => {
            const asIs = await fromOrder.preview(id, {});
            const choices = Object.fromEntries(
              asIs.rows
                .filter((r) => r.kind === "DIFFERS")
                .map((r) => [r.key, "USE_ORDER" as const]),
            );
            const p = await fromOrder.preview(id, choices);
            await fromOrder.apply(
              id,
              {
                choices,
                expectedUpdatedAt: p.updatedAt,
                expectedNewTotal: p.newInvoiceTotal!,
                expectedOrderTotal: p.orderTotalAfter!,
              },
              null,
            );
          });
        }
        expect(await liveInvoiceTotal(orderId)).toBe(75);
      }
      expect(await flag()).toEqual({ flagged: false });
    },
  );

  const UNDO_STOP_409 = {
    status: 409,
    response: {
      code: "ORDER_HAS_RETURN",
      message: "An order on this stop has a return. To undo the stop, cancel the return first.",
    },
  };

  beforeEach(() => mockMessaging.notifyEvent.mockClear());

  it("RO-1: refusing every line closes the order REFUSED, one ORDER_REFUSED, no DELIVERED notice; draft $ observed", async () => {
    const s = await seedStop("ro1", [
      {
        key: "A",
        lines: [
          { qty: 10, price: 10 },
          { qty: 4, price: 5 },
        ],
      },
    ]);
    const [l1, l2] = s.orders.A.lineIds;
    await tenantCtx.run(s.tenantId, () =>
      routesService.completeWithPayment(
        s.run.id,
        s.runStop.id,
        { deliveries: [refuse(l1), refuse(l2)] } as never,
        OPERATOR,
      ),
    );
    const o = await orderRow(s.orders.A.id);
    expect({ status: o.status, deliveredAt: o.deliveredAt }).toEqual({
      status: "REFUSED",
      deliveredAt: null,
    });
    expect(noticeKinds()).toEqual(["ORDER_REFUSED"]);
    expect(mockMessaging.notifyEvent.mock.calls[0][1].vars).toEqual({ orderNumber: o.orderNumber });
    // OBSERVED (SA-1101 §2.2): the refused order's live invoice total. $0 expected; above $0 goes back to the SA.
    const observed = await liveInvoiceTotal(s.orders.A.id);
    console.info(`SA-1101 RO-1 observed refused-order invoice total: $${observed}`);
    expect(observed).toBe(0);
  });

  it("RO-2: a mixed stop - A delivered in full, B refused in full - each gets its own outcome and notice", async () => {
    const s = await seedStop("ro2", [
      { key: "A", lines: [{ qty: 10, price: 10 }] },
      { key: "B", lines: [{ qty: 4, price: 5 }] },
    ]);
    await tenantCtx.run(s.tenantId, () =>
      routesService.completeWithPayment(
        s.run.id,
        s.runStop.id,
        {
          deliveries: [deliver(s.orders.A.lineIds[0], 10), refuse(s.orders.B.lineIds[0])],
        } as never,
        OPERATOR,
      ),
    );
    const a = await orderRow(s.orders.A.id);
    const b = await orderRow(s.orders.B.id);
    const stop = await prisma.routeRunStop.findUniqueOrThrow({ where: { id: s.runStop.id } });
    expect([a.status, b.status]).toEqual(["DELIVERED", "REFUSED"]);
    expect(a.deliveredAt).not.toBeNull();
    expect(stop.completedAt).not.toBeNull();
    expect(b.deliveredAt).toBeNull();
    expect([...noticeKinds()].sort()).toEqual(["DELIVERED", "ORDER_REFUSED"]);

    // RO-4: reopening the stop returns both to CONFIRMED with no delivered date left behind.
    await tenantCtx.run(s.tenantId, () =>
      routesService.reopenStop(s.run.id, s.runStop.id, OPERATOR),
    );
    const [a2, b2] = [await orderRow(s.orders.A.id), await orderRow(s.orders.B.id)];
    expect([a2.status, b2.status]).toEqual(["CONFIRMED", "CONFIRMED"]);
    expect([a2.deliveredAt, b2.deliveredAt]).toEqual([null, null]);
  });

  it("RO-3: a line delivered short (10 -> 7) is DELIVERED with deliveredAt set", async () => {
    const s = await seedStop("ro3", [{ key: "A", lines: [{ qty: 10, price: 10 }] }]);
    await tenantCtx.run(s.tenantId, () =>
      routesService.completeWithPayment(
        s.run.id,
        s.runStop.id,
        {
          deliveries: [
            { orderItemId: s.orders.A.lineIds[0], type: "PARTIAL", quantityDelivered: 7 },
          ],
        } as never,
        OPERATOR,
      ),
    );
    const o = await orderRow(s.orders.A.id);
    expect(o.status).toBe("DELIVERED");
    expect(o.deliveredAt).not.toBeNull();
    expect(noticeKinds()).toEqual(["DELIVERED"]);
  });

  it("RO-13: the bare /complete path closes a fully refused order REFUSED with the same notice", async () => {
    const s = await seedStop("ro13", [{ key: "A", lines: [{ qty: 6, price: 10 }] }]);
    await tenantCtx.run(s.tenantId, () =>
      routesService.completeStop(
        s.run.id,
        s.runStop.id,
        { deliveries: [refuse(s.orders.A.lineIds[0])] } as never,
        OPERATOR,
      ),
    );
    const o = await orderRow(s.orders.A.id);
    expect({ status: o.status, deliveredAt: o.deliveredAt }).toEqual({
      status: "REFUSED",
      deliveredAt: null,
    });
    expect(noticeKinds()).toEqual(["ORDER_REFUSED"]);
  });

  it("RO-8: refuse -> Deliver again -> createRun sweeps it onto a new stop -> full close = DELIVERED, one full invoice", async () => {
    const s = await seedStop("ro8", [{ key: "A", lines: [{ qty: 10, price: 10 }] }]);
    const [line] = s.orders.A.lineIds;
    await tenantCtx.run(s.tenantId, () =>
      routesService.completeWithPayment(
        s.run.id,
        s.runStop.id,
        { deliveries: [refuse(line)] } as never,
        OPERATOR,
      ),
    );
    const refused = await orderRow(s.orders.A.id);
    expect(refused.status).toBe("REFUSED");
    // The red value on master's tree: a refusal leaves the order linked to the stop that refused it.
    expect(refused.routeRunStopId).toBe(s.runStop.id);

    await deliverAgainAndCloseInFull(s, line);

    // OBSERVE (A-3): the order's live invoice after the full close. Expected one live invoice at 10 x 10.
    const live = await prisma.invoice.findMany({
      where: { orderId: s.orders.A.id, status: { not: "VOID" } },
    });
    console.info(
      `SA-1101 RO-8 observed live invoices after the full close: ${live.length} totalling $${live.reduce((t, i) => t + Number(i.total), 0)}`,
    );
    expect(live.length).toBe(1);
    expect(Number(live[0].total)).toBe(100);
  }, 120_000);

  it("RO-16: RO-15, then cancel the return -> Deliver again -> full close: stock = start - 10 at the end", async () => {
    const s = await seedStop("ro16", [{ key: "A", lines: [{ qty: SOLD, price: 10 }] }]);
    const [line] = s.orders.A.lineIds;
    const productId = await bookStock(s, line);
    await refuseTheStop(s, line);
    const returnId = await receivedReturn(s, productId, line, 4);
    expect(await stockOf(productId)).toBe(START - SOLD + 4);
    // RO-15's block: the live return stops Deliver again.
    const refused = await orderRow(s.orders.A.id);
    await expect(
      tenantCtx.run(s.tenantId, async () =>
        updateStatusWithShipMarker(
          { prisma },
          refused as never,
          { status: "CONFIRMED" as never },
          staffJwt(s),
          buildStatusUpdateData(refused, "CONFIRMED" as never, { isDeliveredDemotion: false }),
        ),
      ),
    ).rejects.toMatchObject({ response: { code: "ORDER_HAS_RETURN" } });

    await tenantCtx.run(s.tenantId, () => returnsService.cancel(returnId, staffJwt(s)));
    expect(await stockOf(productId)).toBe(START - SOLD);
    await deliverAgainAndCloseInFull(s, line);
    expect((await orderRow(s.orders.A.id)).status).toBe("DELIVERED");
    expect(await stockOf(productId)).toBe(START - SOLD); // a value of start - 6 means N was high by 4
  }, 120_000);

  describe("A-4: Undo the stop is refused while an order on it has a live return", () => {
    it("RO-21: refuse -> staff return of 4 received with restock -> Undo the stop = 409; nothing changes, stock = start - 10 + 4", async () => {
      const s = await seedStop("ro21", [{ key: "A", lines: [{ qty: SOLD, price: 10 }] }]);
      const [line] = s.orders.A.lineIds;
      const productId = await bookStock(s, line);
      await refuseTheStop(s, line);
      await receivedReturn(s, productId, line, 4);
      const rowsBefore = await mutationRows(s);
      expect(rowsBefore).toBeGreaterThan(0);

      await expect(undoTheStop(s)).rejects.toMatchObject(UNDO_STOP_409);

      expect((await orderRow(s.orders.A.id)).status).toBe("REFUSED");
      expect(
        (await prisma.routeRunStop.findUniqueOrThrow({ where: { id: s.runStop.id } })).status,
      ).toBe("COMPLETED");
      expect(await mutationRows(s)).toBe(rowsBefore); // the evidence is still there
      expect(await stockOf(productId)).toBe(START - SOLD + 4);
    }, 120_000);

    it("RO-22: the same with a DELIVERED order and a return of 4 = 409, status DELIVERED", async () => {
      const s = await seedStop("ro22", [{ key: "A", lines: [{ qty: SOLD, price: 10 }] }]);
      const [line] = s.orders.A.lineIds;
      const productId = await bookStock(s, line);
      await tenantCtx.run(s.tenantId, () =>
        routesService.completeWithPayment(
          s.run.id,
          s.runStop.id,
          { deliveries: [deliver(line, SOLD)] } as never,
          OPERATOR,
        ),
      );
      expect((await orderRow(s.orders.A.id)).status).toBe("DELIVERED");
      await staffReturn(s, productId, line, 4);

      await expect(undoTheStop(s)).rejects.toMatchObject(UNDO_STOP_409);
      expect((await orderRow(s.orders.A.id)).status).toBe("DELIVERED");
    }, 120_000);

    it("RO-34 (SA-1101 A-6): an INLINE return sourced from the stop's order but carried by another order = 409; the stop stays COMPLETED", async () => {
      const s = await seedStop("ro34", [{ key: "A", lines: [{ qty: SOLD, price: 10 }] }]);
      const [line] = s.orders.A.lineIds;
      const productId = await bookStock(s, line);
      await tenantCtx.run(s.tenantId, () =>
        routesService.completeWithPayment(
          s.run.id,
          s.runStop.id,
          { deliveries: [deliver(line, SOLD)] } as never,
          OPERATOR,
        ),
      );
      expect((await orderRow(s.orders.A.id)).status).toBe("DELIVERED");
      const source = await orderRow(s.orders.A.id);
      const carrier = await prisma.order.create({
        data: {
          customerId: source.customerId,
          status: "CONFIRMED",
          orderNumber: `SA1101-${RUN_SUFFIX}-ro34-carrier`,
          subtotal: 0,
          tax: 0,
          total: 0,
          tenantId: s.tenantId,
        },
      });
      await seedInlineReturn(prisma as never, {
        tenantId: s.tenantId,
        customerId: source.customerId,
        carryingOrderId: carrier.id,
        sourceOrderId: s.orders.A.id,
        productId,
      });

      await expect(undoTheStop(s)).rejects.toMatchObject(UNDO_STOP_409);
      expect(
        (await prisma.routeRunStop.findUniqueOrThrow({ where: { id: s.runStop.id } })).status,
      ).toBe("COMPLETED");
      expect((await orderRow(s.orders.A.id)).status).toBe("DELIVERED");
    }, 120_000);

    it("RO-23: RO-21, then cancel the return -> Undo the stop = 200; CONFIRMED, stock = start - 10", async () => {
      const s = await seedStop("ro23", [{ key: "A", lines: [{ qty: SOLD, price: 10 }] }]);
      const [line] = s.orders.A.lineIds;
      const productId = await bookStock(s, line);
      await refuseTheStop(s, line);
      const returnId = await receivedReturn(s, productId, line, 4);
      await expect(undoTheStop(s)).rejects.toMatchObject(UNDO_STOP_409);

      await tenantCtx.run(s.tenantId, () => returnsService.cancel(returnId, staffJwt(s)));
      await undoTheStop(s); // a dead (CANCELLED) return does not count
      expect((await orderRow(s.orders.A.id)).status).toBe("CONFIRMED");
      expect(await stockOf(productId)).toBe(START - SOLD);
    }, 120_000);
  });

  describe("B785: every line with something left needs an entry in deliveries", () => {
    const twoLines = [
      {
        key: "A",
        lines: [
          { qty: 10, price: 10 },
          { qty: 4, price: 5 },
        ],
      },
    ];
    const stopState = async (s: { runStop: { id: string }; tenantId: string }) => ({
      stop: (await prisma.routeRunStop.findUniqueOrThrow({ where: { id: s.runStop.id } })).status,
      mutations: await prisma.deliveryMutation.count({ where: { tenantId: s.tenantId } }),
    });

    it("RO-6: deliveries [] on an order with something left is a 400; the stop stays open, nothing written", async () => {
      const s = await seedStop("ro6", twoLines);
      await expect(
        tenantCtx.run(s.tenantId, () =>
          routesService.completeWithPayment(
            s.run.id,
            s.runStop.id,
            { deliveries: [] } as never,
            OPERATOR,
          ),
        ),
      ).rejects.toMatchObject({ response: { code: "STOP_DELIVERY_LINES_MISSING" } });
      expect(await stopState(s)).toEqual({ stop: "IN_PROGRESS", mutations: 0 });
      expect((await orderRow(s.orders.A.id)).status).toBe("OUT_FOR_DELIVERY");
    });

    it("RO-6b: two lines and an entry for one is a 400 naming one missing", async () => {
      const s = await seedStop("ro6b", twoLines);
      await expect(
        tenantCtx.run(s.tenantId, () =>
          routesService.completeWithPayment(
            s.run.id,
            s.runStop.id,
            { deliveries: [deliver(s.orders.A.lineIds[0], 10)] } as never,
            OPERATOR,
          ),
        ),
      ).rejects.toThrow(/1 line is missing/);
      expect(await stopState(s)).toEqual({ stop: "IN_PROGRESS", mutations: 0 });
    });

    it("RO-6c (guard): naming every line with something left closes the stop as before", async () => {
      const s = await seedStop("ro6c", twoLines);
      const [a, b] = s.orders.A.lineIds;
      await tenantCtx.run(s.tenantId, () =>
        routesService.completeWithPayment(
          s.run.id,
          s.runStop.id,
          { deliveries: [deliver(a, 10), deliver(b, 4)] } as never,
          OPERATOR,
        ),
      );
      expect((await orderRow(s.orders.A.id)).status).toBe("DELIVERED");
    });
  });

  describe("B782: startedAt on start or complete, never on cancel", () => {
    it("RO-5: COMPLETED from SCHEDULED stamps startedAt; RO-5b: CANCELLED from SCHEDULED does not", async () => {
      const done = await seedStop(
        "ro5",
        [{ key: "A", lines: [{ qty: 1, price: 1 }] }],
        "SCHEDULED",
      );
      await prisma.routeRunStop.update({
        where: { id: done.runStop.id },
        data: { status: "SKIPPED" },
      });
      await tenantCtx.run(done.tenantId, () =>
        routesService.updateRunStatus(done.run.id, { status: "COMPLETED" } as never, OPERATOR),
      );
      const completed = await prisma.routeRun.findUniqueOrThrow({ where: { id: done.run.id } });
      expect(completed.startedAt).not.toBeNull();

      const gone = await seedStop(
        "ro5b",
        [{ key: "A", lines: [{ qty: 1, price: 1 }] }],
        "SCHEDULED",
      );
      await tenantCtx.run(gone.tenantId, () =>
        routesService.updateRunStatus(gone.run.id, { status: "CANCELLED" } as never, OPERATOR),
      );
      const cancelled = await prisma.routeRun.findUniqueOrThrow({ where: { id: gone.run.id } });
      expect(cancelled.startedAt).toBeNull();
    });
  });
});
