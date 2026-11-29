/**
 * B149 / B186 (SA-1418 R1-R4), end to end on real Postgres through the REAL RoutesService:
 *   R1 (B186): an order linked to an open stop AFTER dispatch makes the payload say age required (the stored pair was
 *      false), and completing without the check is refused AGE_CHECK_REQUIRED.
 *   R2: a category switched OFF after dispatch: the payload is not required (the stored pair was a stale true) and
 *      completion passes without the check.
 *   R3: a category switched ON after dispatch: the open stop requires it in payload AND gate, a completed stop keeps
 *      its recorded pair.
 *   R4: completion writes the live pair onto the stop (true and false), and the POD view of the completed stop shows it.
 *
 * The REAL RoutesService and InvoicesService run; every other collaborator is mocked at the module boundary as
 * stop-outcome-refused.db.spec.ts does. Collected only by jest.db.config.js (npm run local:test:db).
 *
 * SAFETY: throwaway qa-b149rt-<run>-<n>-<label> tenants approved by assertTestTenant; afterAll deletes exactly the
 * tenants THIS run created, best-effort.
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
import { MessagingService } from "../messaging/messaging.service";
import { StorageService } from "../storage/storage.service";
import { EntitlementsService } from "../billing/entitlements.service";
import { EntitlementAuthority } from "../billing/entitlement-authority.service";
import { FeatureConfigService } from "../billing/feature-config.service";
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
    `qa-b149rt-${RUN_SUFFIX}-${tenantSeq}-${label}`,
    "regulated-live-completion-b149.db.spec.ts",
  );
}

describeDb("B149 / B186 live regulated requirement through RoutesService, real Postgres", () => {
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let routesService: RoutesService;
  let invoicesService: InvoicesService;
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
    await prisma.auditLog.deleteMany({ where: { tenantId } });
    await prisma.advancePayment.deleteMany({ where: { tenantId } });
    await prisma.invoicePayment.deleteMany({ where: { invoice: { tenantId } } });
    await prisma.deliveryMutation.deleteMany({ where: { tenantId } });
    await prisma.stockMovement.deleteMany({ where: { tenantId } });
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

  const OPERATOR = { sub: "b149-operator", role: "OPERATOR" } as never;

  /**
   * One IN_PROGRESS run with one IN_PROGRESS stop carrying one plain order (an unflagged category) whose stored pair is
   * `storedPair`, the way dispatch left it. `addOrder` links a further order (a product in `categoryId`) to the stop.
   */
  async function seed(label: string, storedPair: { age: boolean; id: boolean }) {
    const slug = freshTenantSlug(label);
    const tenant = await prisma.tenant.create({ data: { slug, name: `B149 ${slug}` } });
    createdTenantIds.push(tenant.id);
    const tenantId = tenant.id;
    const user = await prisma.user.create({
      data: {
        email: `${tenantId}-${label}@example.invalid`,
        username: `${tenantId}-${label}`,
        role: "CUSTOMER",
        tenantId,
      },
    });
    const customer = await prisma.customer.create({
      data: {
        userId: user.id,
        businessName: `B149 ${label}`,
        contactName: `B149 ${label}`,
        tenantId,
      },
    });
    const route = await prisma.route.create({ data: { name: `B149 route ${label}`, tenantId } });
    const routeStop = await prisma.routeStop.create({
      data: { routeId: route.id, customerId: customer.id, stopNumber: 1, tenantId },
    });
    const run = await prisma.routeRun.create({
      data: {
        routeId: route.id,
        status: "IN_PROGRESS",
        scheduledDate: new Date(),
        startedAt: new Date(),
        tenantId,
      },
    });
    const runStop = await prisma.routeRunStop.create({
      data: {
        routeRunId: run.id,
        routeStopId: routeStop.id,
        customerId: customer.id,
        stopNumber: 1,
        status: "IN_PROGRESS",
        ageCheckRequired: storedPair.age,
        identityCheckRequired: storedPair.id,
        tenantId,
      },
    });
    const category = (data: { requiresAgeCheck?: boolean; requiresIdCheck?: boolean }) =>
      prisma.trackedCategory.create({
        data: { tenantId, name: `cat-${randomUUID().slice(0, 6)}`, ...data },
      });
    const addOrder = async (categoryId: string | null) => {
      const product = await prisma.product.create({
        data: {
          name: `P ${randomUUID().slice(0, 6)}`,
          unit: "each",
          pricePerUnit: 10,
          trackedCategoryId: categoryId,
          tenantId,
        },
      });
      const order = await prisma.order.create({
        data: {
          customerId: customer.id,
          status: "OUT_FOR_DELIVERY",
          orderNumber: `B149-${RUN_SUFFIX}-${randomUUID().slice(0, 6)}`,
          routeRunId: run.id,
          routeRunStopId: runStop.id,
          subtotal: 10,
          tax: 0,
          total: 10,
          tenantId,
        },
      });
      const line = await prisma.orderItem.create({
        data: {
          orderId: order.id,
          productId: product.id,
          trackedCategoryId: categoryId,
          qty: 1,
          unitPrice: 10,
          subtotal: 10,
          tenantId,
        },
      });
      await tenantCtx.run(tenantId, () => invoicesService.createInvoiceFromOrder(order.id));
      return { order, line };
    };
    const inTenant = <T>(fn: () => Promise<T>) => tenantCtx.run(tenantId, fn);
    const payload = async () => {
      const read: any = await inTenant(() => routesService.findOneRun(run.id, OPERATOR));
      const stop = read.stops.find((s: { id: string }) => s.id === runStop.id);
      return { age: stop.ageCheckRequired, id: stop.identityCheckRequired };
    };
    const pod = () => inTenant(() => routesService.getStopPod(run.id, runStop.id, OPERATOR));
    const complete = (lineIds: string[], capture: Record<string, unknown> = {}) =>
      inTenant(() =>
        routesService.completeWithPayment(
          run.id,
          runStop.id,
          {
            deliveries: lineIds.map((id) => ({
              orderItemId: id,
              type: "DELIVERED",
              quantityDelivered: 1,
            })),
            ...capture,
          } as never,
          OPERATOR,
        ),
      );
    const setSignature = () =>
      prisma.routeRunStop.update({
        where: { id: runStop.id },
        data: { signatureUrl: "already-captured" },
      });
    const stored = () => prisma.routeRunStop.findUniqueOrThrow({ where: { id: runStop.id } });
    return {
      tenantId,
      runStop,
      category,
      addOrder,
      payload,
      pod,
      complete,
      setSignature,
      stored,
    };
  }

  const refusalReason = async (p: Promise<unknown>) => {
    try {
      await p;
    } catch (e: any) {
      const res = e.getResponse?.() ?? {};
      return { code: res.code, reason: res.reason };
    }
    return null;
  };

  it("R1 (B186): an order linked after dispatch makes the payload say age required, and completing without the check is refused", async () => {
    const s = await seed("r1", { age: false, id: false }); // dispatch stamped false
    const plain = await s.addOrder(null);
    expect(await s.payload()).toEqual({ age: false, id: false });

    const gated = await s.category({ requiresAgeCheck: true });
    const late = await s.addOrder(gated.id); // linked to the open stop after dispatch

    expect(await s.payload()).toEqual({ age: true, id: false }); // wrong on master: false
    expect((await s.pod()).ageCheckRequired).toBe(true);
    expect(await refusalReason(s.complete([plain.line.id, late.line.id]))).toEqual({
      code: "REGULATED_POD_REQUIRED",
      reason: "SIGNATURE_REQUIRED",
    });
    await s.setSignature();
    expect(await refusalReason(s.complete([plain.line.id, late.line.id]))).toEqual({
      code: "REGULATED_POD_REQUIRED",
      reason: "AGE_CHECK_REQUIRED",
    });
    expect((await s.stored()).status).toBe("IN_PROGRESS"); // refused: nothing written
  });

  it("R2: a category switched OFF after dispatch: the payload is not required and completion passes without the check", async () => {
    const s = await seed("r2", { age: true, id: false }); // dispatch stamped a true that is stale now
    const cat = await s.category({ requiresAgeCheck: true });
    const only = await s.addOrder(cat.id);
    expect((await s.payload()).age).toBe(true);

    await prisma.trackedCategory.update({
      where: { id: cat.id },
      data: { requiresAgeCheck: false },
    });

    expect(await s.payload()).toEqual({ age: false, id: false }); // wrong on master: true
    expect((await s.pod()).ageCheckRequired).toBe(false);
    await expect(s.complete([only.line.id])).resolves.toBeDefined(); // no signature, no age check needed
    expect((await s.stored()).status).toBe("COMPLETED");
  });

  it("R3: a category switched ON after dispatch is required in payload and gate; a completed stop keeps its recorded pair", async () => {
    const open = await seed("r3open", { age: false, id: false });
    const cat = await open.category({});
    const line = await open.addOrder(cat.id);
    expect((await open.payload()).age).toBe(false);

    await prisma.trackedCategory.update({ where: { id: cat.id }, data: { requiresIdCheck: true } });

    expect(await open.payload()).toEqual({ age: false, id: true });
    await open.setSignature();
    expect(await refusalReason(open.complete([line.line.id]))).toEqual({
      code: "REGULATED_POD_REQUIRED",
      reason: "ID_CHECK_REQUIRED",
    });

    // A stop completed BEFORE the flag existed keeps the pair recorded at completion.
    const done = await seed("r3done", { age: false, id: false });
    const cat2 = await done.category({});
    const l2 = await done.addOrder(cat2.id);
    await done.complete([l2.line.id]);
    await prisma.trackedCategory.update({
      where: { id: cat2.id },
      data: { requiresIdCheck: true },
    });
    expect(await done.payload()).toEqual({ age: false, id: false });
    expect((await done.stored()).identityCheckRequired).toBe(false);
  });

  it("R4: completion writes the live pair onto the stop (true and false) and the POD view shows it", async () => {
    const reg = await seed("r4reg", { age: false, id: false });
    const cat = await reg.category({ requiresAgeCheck: true, requiresIdCheck: true });
    const l1 = await reg.addOrder(cat.id);
    await reg.setSignature();
    await reg.complete([l1.line.id], {
      ageVerified: true,
      identityVerified: true,
      identityType: "DRIVERS_LICENSE",
    });
    const row = await reg.stored();
    expect({ age: row.ageCheckRequired, id: row.identityCheckRequired }).toEqual({
      age: true,
      id: true,
    });
    const view = await reg.pod();
    expect({ age: view.ageCheckRequired, id: view.identityCheckRequired }).toEqual({
      age: true,
      id: true,
    });

    const plain = await seed("r4plain", { age: true, id: true }); // stale true on a stop with nothing gated
    const l2 = await plain.addOrder(null);
    await plain.complete([l2.line.id]);
    const row2 = await plain.stored();
    expect({ age: row2.ageCheckRequired, id: row2.identityCheckRequired }).toEqual({
      age: false,
      id: false,
    });
    const view2 = await plain.pod();
    expect({ age: view2.ageCheckRequired, id: view2.identityCheckRequired }).toEqual({
      age: false,
      id: false,
    });
  });
});
