/**
 * B1530 (HIGH, stock): the invoice-to-order back-sync (`recomputeOrderFromInvoices`) rewrites a non-draft order's
 * lines from its invoices, and it used to write no stock row. A DRAFT invoice left on a delivered order, raised from
 * 10 to 12, left the order line at 12 and the order's SALE rows at -10; a product added on that draft got an order
 * line and no SALE row. On-hand read 2 (or 3) pieces too high, and a later order edit or cancel credited pieces that
 * never left. The stock ledger agreed with itself, so the drift report could not see it.
 *
 * The fix settles the back-sync through the order's own stock settle (`settleStockForEdit`, the one writer behind
 * `applyStockMovements`) in the recompute's transaction, from the lines as they stood under the order lock to the
 * lines it wrote. These cases pin the parity: Σ the order's SALE rows = -(the booked pieces of its lines).
 *
 * DB lane only (`jest.db.config.js`, `.db.spec.ts$`): the settle locks product rows and writes the counter and the
 * ledger in one transaction, which a mocked Prisma cannot prove. `requireLocalDatabaseUrl()` refuses a non-local host.
 *
 * SAFETY: every tenant is a throwaway `qa-b1530-<run>-<n>-<label>` slug (`assertTestTenant`); `afterAll` deletes
 * exactly the tenants this run created, in FK order.
 */

jest.mock("./invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({
    getOrGenerate: jest.fn().mockResolvedValue("https://example.com/invoice.pdf"),
  })),
}));
jest.mock("../storage/compress.util", () => ({
  compressDocument: jest.fn(),
}));

import { Test, TestingModule } from "@nestjs/testing";
import { MovementType } from "@prisma/client";
import { randomUUID } from "crypto";
import { InvoicesService } from "./invoices.service";
import { InvoicePdfService } from "./invoice-pdf.service";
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
import { EntitlementAuthority } from "../billing/entitlement-authority.service";
import { CommissionEngineService } from "../sales-agents/commission-engine.service";
import { SellingRestrictionsService } from "../selling-restrictions/selling-restrictions.service";
import { EstimatesService } from "../estimates/estimates.service";
import { NumberingService } from "../import/numbering.service";
import { applyStockMovements } from "../inventory/stock-movements";
import { orderStockReference } from "../orders/order-stock";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN_SUFFIX = randomUUID().slice(0, 8);
let tenantSeq = 0;
function freshTenantSlug(label: string): string {
  tenantSeq += 1;
  return assertTestTenant(
    `qa-b1530-${RUN_SUFFIX}-${tenantSeq}-${label}`,
    "backsync-stock-parity.db.spec.ts",
  );
}

describeDb("B1530: an invoice back-sync settles the order's stock, real Postgres", () => {
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let invoicesService: InvoicesService;
  const createdTenantIds: string[] = [];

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
            set: jest.fn().mockResolvedValue(undefined),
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

    invoicesService = module.get(InvoicesService);
  });

  afterAll(async () => {
    for (const tenantId of createdTenantIds) {
      // eslint-disable-next-line no-await-in-loop
      await cleanupTenant(tenantId).catch(() => {
        // Best-effort: a failed cleanup must never mask a test's own result.
      });
    }
    await prisma?.$disconnect();
  });

  async function cleanupTenant(tenantId: string): Promise<void> {
    await prisma.regulatedSalesLedger.deleteMany({ where: { tenantId } });
    await prisma.auditLog.deleteMany({ where: { tenantId } });
    await prisma.stockMovement.deleteMany({ where: { tenantId } });
    await prisma.deliveryMutation.deleteMany({ where: { tenantId } });
    await prisma.invoiceItem.deleteMany({ where: { tenantId } });
    await prisma.invoice.deleteMany({ where: { tenantId } });
    await prisma.orderRevision.deleteMany({ where: { tenantId } });
    await prisma.orderItem.deleteMany({ where: { tenantId } });
    await prisma.order.deleteMany({ where: { tenantId } });
    await prisma.customer.deleteMany({ where: { tenantId } });
    await prisma.product.deleteMany({ where: { tenantId } });
    await prisma.user.deleteMany({ where: { tenantId } });
    await prisma.tenant.delete({ where: { id: tenantId } });
  }

  /**
   * A DELIVERED order (no route stop) for 10 x product A at $5, delivered in full (a DELIVERED evidence row), whose
   * create settled -10 (A's counter 100 -> 90), and the DRAFT invoice the delivery left for review, billing all 10.
   */
  async function seedDeliveredWithDraft(label: string) {
    const slug = freshTenantSlug(label);
    const tenant = await prisma.tenant.create({ data: { slug, name: `B1530 ${slug}` } });
    createdTenantIds.push(tenant.id);
    const tenantId = tenant.id;
    const user = await prisma.user.create({
      data: { email: `${slug}@example.invalid`, username: slug, role: "CUSTOMER", tenantId },
    });
    const customer = await prisma.customer.create({
      data: {
        userId: user.id,
        businessName: `acme ${label}`,
        contactName: `acme ${label}`,
        tenantId,
      },
    });
    const pA = await prisma.product.create({
      data: { name: `A ${slug}`, unit: "ea", pricePerUnit: 5, currentStock: 100, tenantId },
    });
    const pB = await prisma.product.create({
      data: { name: `B ${slug}`, unit: "ea", pricePerUnit: 4, currentStock: 50, tenantId },
    });
    const order = await prisma.order.create({
      data: { customerId: customer.id, status: "DELIVERED", subtotal: 50, total: 50, tenantId },
    });
    const line = await prisma.orderItem.create({
      data: {
        orderId: order.id,
        productId: pA.id,
        status: "DELIVERED",
        qty: 10,
        deliveredQty: 10,
        unitPrice: 5,
        subtotal: 50,
        invoicedQty: 10,
        tenantId,
      },
    });
    await prisma.deliveryMutation.create({
      data: {
        tenantId,
        orderId: order.id,
        orderItemId: line.id,
        productId: pA.id,
        type: "DELIVERED",
        quantityDelivered: 10,
      },
    });
    // The order's own create settle: one SALE row of -10 through the one writer.
    await tenantCtx.run(tenantId, () =>
      prisma.$transaction((tx) =>
        applyStockMovements(tx, tenantId, [
          {
            productId: pA.id,
            type: MovementType.SALE,
            quantity: -10,
            reference: orderStockReference(order.id),
            notes: "CREATE",
          },
        ]),
      ),
    );
    const invoice = await prisma.invoice.create({
      data: {
        tenantId,
        customerId: customer.id,
        orderId: order.id,
        invoiceNumber: `INV-B1530-${RUN_SUFFIX}-${tenantSeq}`,
        status: "DRAFT",
        subtotal: 50,
        total: 50,
      },
    });
    const item = await prisma.invoiceItem.create({
      data: {
        tenantId,
        invoiceId: invoice.id,
        productId: pA.id,
        orderItemId: line.id,
        description: "A",
        qty: 10,
        unitPrice: 5,
        subtotal: 50,
      },
    });
    return { tenantId, order, line, invoice, item, pA, pB };
  }

  /** Σ of the order's SALE rows for one product, and that product's counter. */
  async function stockOf(orderId: string, productId: string) {
    const rows = await prisma.stockMovement.findMany({
      where: { productId, reference: orderStockReference(orderId) },
    });
    const product = await prisma.product.findUnique({ where: { id: productId } });
    return {
      sum: rows.reduce((s, r) => s + Number(r.quantity), 0),
      onHand: Number(product!.currentStock),
    };
  }

  const edit = (s: Awaited<ReturnType<typeof seedDeliveredWithDraft>>, items: unknown[]) =>
    tenantCtx.run(s.tenantId, () => invoicesService.update(s.invoice.id, { items } as any));

  it("REG-B1530 case A: a post-delivery DRAFT invoice raised 10 to 12 settles 2 more pieces (the order's SALE rows sum to -12)", async () => {
    const s = await seedDeliveredWithDraft("a");
    await edit(s, [{ id: s.item.id, productId: s.pA.id, description: "A", qty: 12, unitPrice: 5 }]);
    const line = await prisma.orderItem.findUnique({ where: { id: s.line.id } });
    expect(Number(line!.qty)).toBe(12);
    // Wrong value before the fix: -10 while the line holds 12, and on-hand 90.
    expect(await stockOf(s.order.id, s.pA.id)).toEqual({ sum: -12, onHand: 88 });
  });

  it("REG-B1530 case B: the same draft adding a new product writes its SALE row (Σ -3 for the new product)", async () => {
    const s = await seedDeliveredWithDraft("b");
    await edit(s, [
      { id: s.item.id, productId: s.pA.id, description: "A", qty: 10, unitPrice: 5 },
      { productId: s.pB.id, description: "B", qty: 3, unitPrice: 4 },
    ]);
    const lines = await prisma.orderItem.findMany({ where: { orderId: s.order.id } });
    expect(lines.find((l) => l.productId === s.pB.id)).toBeDefined();
    // Wrong value before the fix: no row (Σ 0) and on-hand 50.
    expect(await stockOf(s.order.id, s.pB.id)).toEqual({ sum: -3, onHand: 47 });
    expect(await stockOf(s.order.id, s.pA.id)).toEqual({ sum: -10, onHand: 90 });
  });

  it("pin: a cut below what was delivered credits nothing (delivered goods are gone, the order edit's booked floor)", async () => {
    const s = await seedDeliveredWithDraft("c");
    await edit(s, [{ id: s.item.id, productId: s.pA.id, description: "A", qty: 8, unitPrice: 5 }]);
    expect(await stockOf(s.order.id, s.pA.id)).toEqual({ sum: -10, onHand: 90 });
  });

  it("pin: an unchanged save writes no stock row", async () => {
    const s = await seedDeliveredWithDraft("d");
    await edit(s, [{ id: s.item.id, productId: s.pA.id, description: "A", qty: 10, unitPrice: 5 }]);
    const rows = await prisma.stockMovement.count({ where: { tenantId: s.tenantId } });
    expect(rows).toBe(1);
  });
});
