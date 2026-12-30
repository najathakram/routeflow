/**
 * (A `.db.spec.ts` on purpose: the writer censuses scan production files only, and this one only seeds throwaway tenants.)
 * W-1913 PR-B: real-Postgres harness for "move a delivered route order to another customer". Builds the real
 * RoutesService and InvoicesService (as run-settlement.db.spec.ts does) plus the real InvoiceCustomerMove, and seeds an
 * IN_PROGRESS run whose stops each hold one order and its draft invoice. Throwaway `qa-w1913-*` tenants, acme data.
 * Call inside a `describeDb` body: it registers its own beforeAll / afterAll.
 */
import { ConfigService } from "@nestjs/config";
import { Test } from "@nestjs/testing";
import { randomUUID } from "crypto";
import { AuthorizationGuardService } from "../../authorizations/authorization-guard.service";
import { EntitlementAuthority } from "../../billing/entitlement-authority.service";
import { EntitlementsService } from "../../billing/entitlements.service";
import { FeatureConfigService } from "../../billing/feature-config.service";
import { describeDb, requireLocalDatabaseUrl } from "../../common/testing/db-spec";
import { warmLockPool } from "../../common/testing/warm-lock-pool";
import { CreditNotesService } from "../../credit-notes/credit-notes.service";
import { EmailService } from "../../email/email.service";
import { RouteFlowGateway } from "../../gateways/routeflow.gateway";
import { NumberingService } from "../../import/numbering.service";
import { MessagingService } from "../../messaging/messaging.service";
import { NotificationsService } from "../../notifications/notifications.service";
import { PrismaService } from "../../prisma/prisma.service";
import { RegulatedLedgerService } from "../../regulated/regulated-ledger.service";
import { RoutesService } from "../../routes/routes.service";
import { CommissionEngineService } from "../../sales-agents/commission-engine.service";
import { EstimatesService } from "../../estimates/estimates.service";
import { SellingRestrictionsService } from "../../selling-restrictions/selling-restrictions.service";
import { StorageService } from "../../storage/storage.service";
import { SystemConfigService } from "../../system-config/system-config.service";
import { TenantContextService } from "../../tenant/tenant-context.service";
import { InvoiceCustomerMove } from "../invoice-customer-move";
import { InvoicePdfService } from "../invoice-pdf.service";
import { InvoicesService } from "../invoices.service";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { assertTestTenant } = require("../../../../../scripts/lib/test-tenants.cjs");

export { describeDb };

export function routeMoveDbHarness(specFile: string) {
  const RUN = randomUUID().slice(0, 8);
  let seq = 0;
  const tenantIds: string[] = [];
  const h = {} as {
    prisma: PrismaService;
    tenantCtx: TenantContextService;
    routes: RoutesService;
    invoices: InvoicesService;
    mover: InvoiceCustomerMove;
  };
  const noop = jest.fn().mockResolvedValue(undefined);

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    h.tenantCtx = new TenantContextService();
    h.prisma = new PrismaService(h.tenantCtx);
    await h.prisma.$connect();
    const commission = {
      syncInvoiceCommissionSafe: noop,
      syncOrderInvoices: noop,
      removeInvoiceCommission: noop,
    };
    const module = await Test.createTestingModule({
      providers: [
        RoutesService,
        InvoicesService,
        {
          provide: SellingRestrictionsService,
          useValue: { assertLinesSellable: jest.fn().mockResolvedValue(undefined) },
        },
        EstimatesService,
        NumberingService,
        { provide: PrismaService, useValue: h.prisma },
        {
          provide: RouteFlowGateway,
          useValue: Object.fromEntries(
            [
              "emitInvoiceUpdated",
              "emitOrderCreated",
              "emitOrderStatusChanged",
              "emitLowStock",
              "emitStopCompleted",
              "emitUrgentOrder",
              "emitRunUpdated",
              "emitDriverStatusUpdated",
            ].map((k) => [k, jest.fn()]),
          ),
        },
        { provide: NotificationsService, useValue: { create: jest.fn(), notify: jest.fn() } },
        { provide: ConfigService, useValue: { get: jest.fn().mockReturnValue(undefined) } },
        { provide: FeatureConfigService, useValue: { get: jest.fn(), isEnabled: jest.fn() } },
        {
          provide: EmailService,
          useValue: {
            sendInvoice: jest.fn().mockResolvedValue({ delivered: true, transport: "resend" }),
            isEmailConfigured: jest.fn().mockResolvedValue(true),
          },
        },
        { provide: InvoicePdfService, useValue: { getOrGenerate: jest.fn() } },
        {
          provide: SystemConfigService,
          useValue: {
            get: jest.fn().mockResolvedValue(null),
            getAll: jest.fn().mockResolvedValue({}),
            set: jest.fn(),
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
          useValue: {
            notify: jest.fn().mockResolvedValue([]),
            notifyEvent: jest.fn().mockResolvedValue(undefined),
          },
        },
        {
          provide: StorageService,
          useValue: {
            upload: jest.fn().mockResolvedValue("stored"),
            presignedUrl: jest.fn().mockResolvedValue("https://signed/url"),
            delete: jest.fn().mockResolvedValue(undefined),
          },
        },
        {
          provide: EntitlementAuthority,
          inject: [EntitlementsService],
          useFactory: (e: { hasFlag?: (t: string, k: string) => Promise<boolean> }) => ({
            can: (t: string, k: string) => e.hasFlag?.(t, k) ?? Promise.resolve(false),
          }),
        },
        { provide: EntitlementsService, useValue: { hasFlag: jest.fn().mockResolvedValue(false) } },
        { provide: CommissionEngineService, useValue: commission },
      ],
    }).compile();
    h.routes = module.get(RoutesService);
    h.invoices = module.get(InvoicesService);
    h.mover = new InvoiceCustomerMove(
      h.prisma,
      commission as never,
      { assertLinesSellable: jest.fn().mockResolvedValue(undefined) } as never,
      { can: async () => false } as never,
      { assertAuthorizedOrThrow: async () => undefined } as never,
    );
    await warmLockPool("order-merge", 2);
  }, 120_000);

  afterAll(async () => {
    const p = h.prisma;
    for (const tenantId of tenantIds) {
      const w = { where: { tenantId } };
      try {
        for (const t of [
          p.auditLog,
          p.regulatedSalesLedger,
          p.regulatedFiling,
          p.advancePayment,
          p.deliveryMutation,
          p.invoiceItem,
          p.systemConfig,
        ])
          await (t as any).deleteMany(w);
        await p.invoicePayment.deleteMany({ where: { invoice: { tenantId } } });
        await p.routeRunStop.updateMany({ ...w, data: { customerAddressId: null } });
        await p.customerAddress.deleteMany(w);
        await p.invoice.updateMany({ ...w, data: { deliveryBatchId: null } });
        for (const t of [
          p.deliveryBatch,
          p.invoice,
          p.trackedCategory,
          p.orderItem,
          p.order,
          p.routeRunStop,
          p.routeRun,
          p.routeStop,
          p.route,
          p.product,
          p.customer,
          p.driver,
          p.user,
        ])
          await (t as any).deleteMany(w);
        await p.tenant.delete({ where: { id: tenantId } });
      } catch {
        // best effort: a failed cleanup never masks a test result
      }
    }
    await p?.$disconnect();
  }, 120_000);

  /**
   * One IN_PROGRESS run, a driver, and `stops` PENDING stops of one order each (6 x $10) with a draft invoice.
   * `extraOrders` puts that many more orders of the same customer on stop 1 (a shared stop).
   */
  async function seed(label: string, stops = 1, extraOrders = 0) {
    const { prisma, tenantCtx, invoices } = h;
    seq += 1;
    const slug = assertTestTenant(`qa-w1913-${RUN}-${seq}-${label}`, specFile);
    const tenantId = (await prisma.tenant.create({ data: { slug, name: `W1913 ${slug}` } })).id;
    tenantIds.push(tenantId);
    const mkUser = (tag: string, role: string) =>
      prisma.user.create({
        data: {
          email: `${tenantId}-${tag}@example.invalid`,
          username: `${tenantId}-${tag}`,
          role: role as never,
          tenantId,
        },
      });
    const mkCustomer = async (tag: string) =>
      prisma.customer.create({
        data: {
          userId: (await mkUser(tag, "CUSTOMER")).id,
          businessName: `Acme ${tag}`,
          contactName: tag,
          tenantId,
        },
      });
    const drvUser = await mkUser("drv", "DRIVER");
    const driver = await prisma.driver.create({
      data: { userId: drvUser.id, contactName: "Acme driver", tenantId },
    });
    const adminUser = await mkUser("adm", "TENANT_ADMIN");
    const product = await prisma.product.create({
      data: { name: `Acme product ${label}`, unit: "each", pricePerUnit: 10, tenantId },
    });
    const route = await prisma.route.create({ data: { name: `Acme route ${label}`, tenantId } });
    const run = await prisma.routeRun.create({
      data: {
        routeId: route.id,
        driverId: driver.id,
        status: "IN_PROGRESS",
        scheduledDate: new Date(),
        startedAt: new Date(Date.now() - 60_000),
        tenantId,
      },
    });
    const rows: Array<{
      stopId: string;
      customerId: string;
      orderId: string;
      itemId: string;
      invoiceId: string;
      routeStopId: string;
    }> = [];
    for (let i = 1; i <= stops; i++) {
      const customer = await mkCustomer(`c${i}`);
      const routeStop = await prisma.routeStop.create({
        data: { routeId: route.id, customerId: customer.id, stopNumber: i, tenantId },
      });
      const stop = await prisma.routeRunStop.create({
        data: {
          routeRunId: run.id,
          routeStopId: routeStop.id,
          customerId: customer.id,
          stopNumber: i,
          status: "PENDING",
          tenantId,
        },
      });
      const extras = i === 1 ? extraOrders : 0;
      let first: { orderId: string; itemId: string; invoiceId: string } | null = null;
      for (let k = 0; k <= extras; k++) {
        const order = await prisma.order.create({
          data: {
            customerId: customer.id,
            status: "OUT_FOR_DELIVERY",
            orderNumber: `W1913-${RUN}-${label}-${i}-${k}`,
            routeRunId: run.id,
            routeRunStopId: stop.id,
            subtotal: 60,
            tax: 0,
            total: 60,
            tenantId,
          },
        });
        const item = await prisma.orderItem.create({
          data: {
            orderId: order.id,
            productId: product.id,
            qty: 6,
            unitPrice: 10,
            subtotal: 60,
            tenantId,
          },
        });
        await tenantCtx.run(tenantId, () => invoices.createInvoiceFromOrder(order.id));
        const inv = await prisma.invoice.findFirstOrThrow({ where: { orderId: order.id } });
        first ??= { orderId: order.id, itemId: item.id, invoiceId: inv.id };
      }
      rows.push({
        stopId: stop.id,
        customerId: customer.id,
        routeStopId: routeStop.id,
        ...first!,
      });
    }
    const target = await mkCustomer("target");
    const third = await mkCustomer("third");
    const ctx = <T>(fn: () => Promise<T>) => tenantCtx.run(tenantId, fn);
    const admin = { sub: adminUser.id, role: "TENANT_ADMIN", tenantId } as never;
    const operator = { sub: "w1913-operator", role: "OPERATOR", tenantId } as never;
    const driverJwt = { sub: drvUser.id, role: "DRIVER", tenantId, username: "drv" } as never;
    return { tenantId, run, rows, target, third, ctx, admin, operator, driverJwt };
  }
  type Seeded = Awaited<ReturnType<typeof seed>>;

  /** Delivers stop `idx` through the real completion path (the run stays IN_PROGRESS). */
  const deliver = (s: Seeded, idx = 0) =>
    s.ctx(() =>
      h.routes.completeStop(
        s.run.id,
        s.rows[idx].stopId,
        {
          deliveries: [
            { orderItemId: s.rows[idx].itemId, type: "DELIVERED", quantityDelivered: 6 },
          ],
        } as never,
        s.operator,
      ),
    );
  const finishRun = (s: Seeded) =>
    h.prisma.routeRun.update({
      where: { id: s.run.id },
      data: { status: "COMPLETED", completedAt: new Date() },
    });
  const token = async (invoiceId: string) =>
    (
      await h.prisma.invoice.findUniqueOrThrow({ where: { id: invoiceId } })
    ).updatedAt.toISOString();
  /** Moves stop `idx`'s invoice to the seeded target customer. */
  const move = async (
    s: Seeded,
    idx = 0,
    over: Record<string, unknown> = {},
    who: unknown = s.admin,
  ) =>
    s.ctx(async () =>
      h.mover.move(
        s.rows[idx].invoiceId,
        {
          customerId: s.target.id,
          expectedUpdatedAt: await token(s.rows[idx].invoiceId),
          reason: "wrong account",
          ...over,
        } as never,
        who as never,
      ),
    );
  return { h, seed, deliver, finishRun, move, token };
}

// The DB lane collects this file, so it carries one test: the harness is exported, and a spec imports it.
describeDb("W-1913 route-move harness", () => {
  it("is exported for the route-order move specs", () => {
    expect(typeof routeMoveDbHarness).toBe("function");
  });
});
