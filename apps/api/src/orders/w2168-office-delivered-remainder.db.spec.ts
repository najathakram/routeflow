/**
 * W-2168 PR A1 - real-Postgres pins: an office "Delivered" after a short route stop bills what the driver delivered,
 * not the units that never left. REAL InvoicesService (not the harness stub of orders-service-db-harness.ts, L-438),
 * driven through the SAME `settleOrderInvoice` changeStatus(DELIVERED) calls. Guards 4-7 stay at the full qty.
 *
 * Runs only under `npm run local:test:db` (jest.db.config.js). Every tenant is a throwaway `qa-w2168-<run>-<n>` slug
 * approved by `assertTestTenant`, deleted in FK order in afterAll.
 */
jest.mock("../invoices/invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({
    getOrGenerate: jest.fn().mockResolvedValue("https://example.com/invoice.pdf"),
  })),
}));
jest.mock("../storage/compress.util", () => ({
  compressDocument: jest.fn(),
}));

import { Test } from "@nestjs/testing";
import { Logger } from "@nestjs/common";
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
import { CommissionEngineService } from "../sales-agents/commission-engine.service";
import { SellingRestrictionsService } from "../selling-restrictions/selling-restrictions.service";
import { EstimatesService } from "../estimates/estimates.service";
import { NumberingService } from "../import/numbering.service";
import { FeatureConfigService } from "../billing/feature-config.service";
import { FeatureConfigStore } from "../billing/feature-config.store";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { entitlementAuthorityFromEntitlements } from "../testing/entitlement-authority-provider";
import { settleOrderInvoice } from "./order-status-invoicing";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);

describeDb("W-2168 A1: an office DELIVERED bills what the driver delivered", () => {
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let invoices: InvoicesService;
  const tenantIds: string[] = [];
  let seq = 0;

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();
    const mod = await Test.createTestingModule({
      providers: [
        InvoicesService,
        {
          provide: SellingRestrictionsService,
          useValue: { assertLinesSellable: jest.fn().mockResolvedValue(undefined) },
        },
        EstimatesService,
        FeatureConfigStore,
        {
          provide: FeatureConfigService,
          useFactory: (p: PrismaService, store: FeatureConfigStore) =>
            new FeatureConfigService(p, store, {} as any, {} as any, {} as any, {} as any),
          inject: [PrismaService, FeatureConfigStore],
        },
        NumberingService,
        { provide: PrismaService, useValue: prisma },
        {
          provide: RouteFlowGateway,
          useValue: {
            emitInvoiceUpdated: jest.fn(),
            emitOrderCreated: jest.fn(),
            emitOrderStatusChanged: jest.fn(),
            emitLowStock: jest.fn(),
            emitStopCompleted: jest.fn(),
            emitUrgentOrder: jest.fn(),
          },
        },
        {
          provide: EmailService,
          useValue: {
            sendInvoice: jest.fn(),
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
        RegulatedLedgerService,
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
        {
          provide: StorageService,
          useValue: { upload: jest.fn(), presignedUrl: jest.fn(), delete: jest.fn() },
        },
        { provide: EntitlementsService, useValue: { hasFlag: jest.fn().mockResolvedValue(false) } },
        entitlementAuthorityFromEntitlements, // #2241
        {
          provide: CommissionEngineService,
          useValue: {
            syncInvoiceCommissionSafe: jest.fn().mockResolvedValue(undefined),
            syncOrderInvoices: jest.fn().mockResolvedValue(undefined),
            removeInvoiceCommission: jest.fn().mockResolvedValue(undefined),
          },
        },
      ],
    }).compile();
    invoices = mod.get(InvoicesService);
  }, 120_000);

  afterAll(async () => {
    const swallow = () => undefined; // a failed cleanup must never mask a test's result
    for (const tenantId of tenantIds) {
      const where = { where: { tenantId } };
      await prisma.regulatedSalesLedger.deleteMany(where).catch(swallow);
      await prisma.invoicePayment.deleteMany(where).catch(swallow);
      await prisma.paymentCounter.deleteMany(where).catch(swallow);
      await prisma.invoiceItem.deleteMany(where).catch(swallow);
      await prisma.invoice.deleteMany(where).catch(swallow);
      await prisma.deliveryMutation.deleteMany(where).catch(swallow);
      await prisma.orderItem.deleteMany(where).catch(swallow);
      await prisma.order.deleteMany(where).catch(swallow);
      await prisma.driver.deleteMany(where).catch(swallow);
      await prisma.product.deleteMany(where).catch(swallow);
      await prisma.customer.deleteMany(where).catch(swallow);
      await prisma.user.deleteMany(where).catch(swallow);
      await prisma.auditLog.deleteMany(where).catch(swallow);
      await prisma.tenant.delete({ where: { id: tenantId } }).catch(swallow);
    }
    await prisma?.$disconnect();
  }, 120_000);

  type Seed = {
    lines: Array<{
      qty: number;
      /** Delivery evidence rows: `route` = a driver wrote it, `office` = no driver / stop. */
      rows?: Array<{ origin: "route" | "office"; qty: number }>;
    }>;
    /** An existing invoice on line 0 covering this many units. */
    invoice?: { qty: number; status: "SENT" | "DRAFT" };
  };

  async function seed(label: string, s: Seed) {
    seq += 1;
    const slug = assertTestTenant(
      `qa-w2168-${RUN}-${seq}-${label}`.slice(0, 60),
      "w2168-office-delivered-remainder.db.spec.ts",
    );
    const tenant = await prisma.tenant.create({ data: { slug, name: `W-2168 ${slug}` } });
    tenantIds.push(tenant.id);
    const tenantId = tenant.id;
    const user = await prisma.user.create({
      data: { email: `${slug}@example.invalid`, username: slug, role: "CUSTOMER", tenantId },
    });
    const customer = await prisma.customer.create({
      data: { userId: user.id, businessName: `c ${label}`, contactName: `c ${label}`, tenantId },
    });
    const driverUser = await prisma.user.create({
      data: { email: `d-${slug}@example.invalid`, username: `d-${slug}`, role: "DRIVER", tenantId },
    });
    const driver = await prisma.driver.create({ data: { userId: driverUser.id, tenantId } });
    const product = await prisma.product.create({
      data: { tenantId, name: `p ${label}`, unit: "each", pricePerUnit: 10 },
    });
    const total = s.lines.reduce((a, l) => a + l.qty * 10, 0);
    const order = await prisma.order.create({
      data: {
        tenantId,
        customerId: customer.id,
        fulfillPath: "PICKUP",
        status: "DELIVERED",
        subtotal: total,
        tax: 0,
        total,
      },
    });
    const lineIds: string[] = [];
    for (const l of s.lines) {
      const li = await prisma.orderItem.create({
        data: {
          tenantId,
          orderId: order.id,
          productId: product.id,
          qty: l.qty,
          unitPrice: 10,
          subtotal: l.qty * 10,
        },
      });
      lineIds.push(li.id);
      for (const r of l.rows ?? []) {
        await prisma.deliveryMutation.create({
          data: {
            tenantId,
            orderId: order.id,
            orderItemId: li.id,
            productId: product.id,
            type: "PARTIAL",
            quantityDelivered: r.qty,
            ...(r.origin === "route" ? { driverId: driver.id } : {}),
          },
        });
      }
    }
    if (s.invoice) {
      const q = s.invoice.qty;
      const inv = await prisma.invoice.create({
        data: {
          tenantId,
          customerId: customer.id,
          orderId: order.id,
          invoiceNumber: `INV-W2168-${RUN}-${seq}`,
          status: s.invoice.status,
          subtotal: q * 10,
          taxAmount: 0,
          total: q * 10,
        },
      });
      await prisma.invoiceItem.create({
        data: {
          tenantId,
          invoiceId: inv.id,
          orderItemId: lineIds[0],
          productId: product.id,
          description: `p ${label}`,
          qty: q,
          unitPrice: 10,
          subtotal: q * 10,
        },
      });
      await prisma.orderItem.update({ where: { id: lineIds[0] }, data: { invoicedQty: q } });
    }
    return { tenantId, orderId: order.id, lineIds };
  }

  /** The office "Delivered" settle: the same call changeStatus(DELIVERED) makes. */
  const settle = (s: { tenantId: string; orderId: string }, handOver = false) =>
    tenantCtx.run(s.tenantId, () =>
      settleOrderInvoice(
        { invoicesService: invoices, prisma } as never,
        s.orderId,
        new Logger("w2168"),
        "delivered",
        false,
        handOver,
      ),
    );

  /** Σ billed qty per order line, over every live invoice of the order. */
  async function billed(orderId: string, lineIds: string[]) {
    const items = await prisma.invoiceItem.findMany({
      where: { invoice: { orderId, status: { not: "VOID" } } },
    });
    return lineIds.map((id) =>
      items.filter((i) => i.orderItemId === id).reduce((a, i) => a + Number(i.qty), 0),
    );
  }

  it("1. route row 6 of 10, invoice at 6 SENT, office DELIVERED: no second invoice, Σ billed qty 6", async () => {
    const s = await seed("sent", {
      lines: [{ qty: 10, rows: [{ origin: "route", qty: 6 }] }],
      invoice: { qty: 6, status: "SENT" },
    });
    expect(await settle(s)).toBeUndefined();
    expect(await prisma.invoice.count({ where: { orderId: s.orderId } })).toBe(1);
    expect(await billed(s.orderId, s.lineIds)).toEqual([6]);
  });

  it("2. route row 6, the 6-unit invoice still an open DRAFT, office DELIVERED: Σ billed 6", async () => {
    const s = await seed("draft", {
      lines: [{ qty: 10, rows: [{ origin: "route", qty: 6 }] }],
      invoice: { qty: 6, status: "DRAFT" },
    });
    await settle(s);
    expect(await billed(s.orderId, s.lineIds)).toEqual([6]);
  });

  it("3. line A route 6 of 10 and line B no row (qty 5): billed 6 and 5", async () => {
    const s = await seed("mixed-lines", {
      lines: [{ qty: 10, rows: [{ origin: "route", qty: 6 }] }, { qty: 5 }],
    });
    await settle(s);
    expect(await billed(s.orderId, s.lineIds)).toEqual([6, 5]);
  });

  it("4. Hole 1: office-only PD rows of 6 (no route row), DELIVERED: billed 10", async () => {
    const s = await seed("office-only", {
      lines: [{ qty: 10, rows: [{ origin: "office", qty: 6 }] }],
    });
    await settle(s);
    expect(await billed(s.orderId, s.lineIds)).toEqual([10]);
  });

  it("5. Hole 2: route 6, then the pickup hand-over (handOver) at either settle site: billed 10", async () => {
    const s = await seed("handover", {
      lines: [{ qty: 10, rows: [{ origin: "route", qty: 6 }] }],
    });
    await settle(s, true);
    expect(await billed(s.orderId, s.lineIds)).toEqual([10]);
  });

  it("6. one line with route 6 and office 4 rows: billed 10", async () => {
    const s = await seed("route-plus-office", {
      lines: [
        {
          qty: 10,
          rows: [
            { origin: "route", qty: 6 },
            { origin: "office", qty: 4 },
          ],
        },
      ],
    });
    await settle(s);
    expect(await billed(s.orderId, s.lineIds)).toEqual([10]);
  });

  it("7. no evidence rows at all: billed 10", async () => {
    const s = await seed("no-evidence", { lines: [{ qty: 10 }] });
    await settle(s);
    expect(await billed(s.orderId, s.lineIds)).toEqual([10]);
  });

  it("7. a 10-unit invoice already SENT: no new invoice", async () => {
    const s = await seed("full-sent", {
      lines: [{ qty: 10, rows: [{ origin: "route", qty: 6 }] }],
      invoice: { qty: 10, status: "SENT" },
    });
    await settle(s);
    expect(await prisma.invoice.count({ where: { orderId: s.orderId } })).toBe(1);
    expect(await billed(s.orderId, s.lineIds)).toEqual([10]);
  });

  it("a second DELIVERED settle after the first bills nothing more", async () => {
    const s = await seed("twice", { lines: [{ qty: 10, rows: [{ origin: "route", qty: 6 }] }] });
    await settle(s);
    await settle(s);
    expect(await billed(s.orderId, s.lineIds)).toEqual([6]);
  });
});
