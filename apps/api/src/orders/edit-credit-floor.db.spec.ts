/**
 * B1595 (NEW-C) + B1536, real Postgres, with a REAL OrdersService over a REAL InvoicesService (B1593 decision
 * 2026-12-02, R2 + its sequencing addendum): an edit may not cut an invoice line below what a live credit note or return
 * already took from it. The order door (C1, C3) and the DRAFT invoice door (REG-B1536) refuse the same way; an increase
 * always passes.
 *
 * Independent of B1594 (line identity): C1 asserts the refusal leaves the stored invoice line and the credit-note item
 * citing it untouched, which holds whether or not a later restatement would re-create the line.
 *
 * Collected only by jest.db.config.js. SAFETY: throwaway `qa-b1595-<run>-<n>` tenants approved by `assertTestTenant`;
 * `afterAll` deletes exactly the tenants this run created, in FK order.
 */
jest.mock("../invoices/invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({
    getOrGenerate: jest.fn().mockResolvedValue("https://example.com/invoice.pdf"),
  })),
}));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));
jest.mock("../notifications/notifications.service", () => ({
  NotificationsService: jest.fn().mockImplementation(() => ({})),
}));

import { Logger } from "@nestjs/common";
import { Test, TestingModule } from "@nestjs/testing";
import { MovementType } from "@prisma/client";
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
import { EntitlementAuthority } from "../billing/entitlement-authority.service";
import { CommissionEngineService } from "../sales-agents/commission-engine.service";
import { SellingRestrictionsService } from "../selling-restrictions/selling-restrictions.service";
import { EstimatesService } from "../estimates/estimates.service";
import { NumberingService } from "../import/numbering.service";
import { ReturnsService } from "../returns/returns.service";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { applyStockMovements } from "../inventory/stock-movements";
import { OrdersService } from "./orders.service";
import { orderStockReference } from "./order-stock";
import { OFFICE_MARKED_NOTE } from "./office-evidence-completion";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);
let tenantSeq = 0;

/** The 409 a refused call threw, or `resolved` when the call went through (the bug's own wrong value). */
async function outcome(p: Promise<unknown>): Promise<{ status: number; body: any } | "resolved"> {
  try {
    await p;
    return "resolved";
  } catch (e: any) {
    if (typeof e?.getStatus !== "function") throw e;
    return { status: e.getStatus(), body: e.getResponse() };
  }
}

describeDb("B1595 + B1536: the credit floor of the order door and the draft door, real Postgres", () => {
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let invoicesService: InvoicesService;
  let orders: any;
  const createdTenantIds: string[] = [];

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();
    const anyMethod = new Proxy(
      {},
      { get: (_t, prop) => (prop === "then" || typeof prop === "symbol" ? undefined : jest.fn()) },
    );
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        InvoicesService,
        ReturnsService,
        {
          provide: SellingRestrictionsService,
          useValue: { assertLinesSellable: jest.fn().mockResolvedValue(undefined) },
        },
        EstimatesService,
        NumberingService,
        { provide: PrismaService, useValue: prisma },
        { provide: RouteFlowGateway, useValue: anyMethod },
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
            previewOrderCreditRelease: jest.fn().mockResolvedValue([]),
            releaseOrderCreditsInTx: jest.fn().mockResolvedValue(undefined),
            create: jest.fn().mockImplementation(async () => ({ id: randomUUID() })),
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
          useValue: { can: jest.fn().mockResolvedValue(false) },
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
    orders = Object.assign(Object.create(OrdersService.prototype), {
      prisma,
      gateway: anyMethod,
      systemConfig: { get: async () => null, getAll: async () => ({}) },
      entitlements: { hasFlag: async () => true },
      sellingRestrictions: {
        getPolicy: async () => ({ enabled: false, addressPrecedence: "BILLING_FIRST" }),
        assertLinesSellable: async () => undefined,
      },
      authGuard: { assertAuthorizedOrThrow: async () => undefined },
      promotionsService: { activeForCatalog: async () => [] },
      tenantCtx,
      invoicesService,
      logger: new Logger("b1595-orders"),
      inlineReturns: {},
      creditNotes: {
        settleOrderCreditsInTx: async () => ({ applied: 0, unapplied: 0 }),
        previewOrderCreditRelease: async () => [],
        releaseOrderCreditsInTx: async () => undefined,
      },
      notifications: {
        sendToCustomer: jest.fn().mockResolvedValue(undefined),
        sendToUser: jest.fn().mockResolvedValue(1),
      },
      messaging: { notifyEvent: jest.fn().mockResolvedValue(undefined) },
      oversellReader: { read: async () => false },
      featureConfig: { getEffectiveMode: async () => "unset" },
    });
  }, 120_000);

  afterAll(async () => {
    for (const tenantId of createdTenantIds) {
      // eslint-disable-next-line no-await-in-loop
      await cleanupTenant(tenantId).catch(() => undefined); // never masks a test's own result
    }
    await prisma?.$disconnect();
  }, 120_000);

  async function cleanupTenant(tenantId: string): Promise<void> {
    const w = { where: { tenantId } };
    await prisma.buyerPaymentRequest.deleteMany(w);
    await prisma.creditNoteItem.deleteMany(w);
    await prisma.creditNote.deleteMany(w);
    await prisma.regulatedSalesLedger.deleteMany(w);
    await prisma.auditLog.deleteMany(w);
    await prisma.stockMovement.deleteMany(w);
    await prisma.returnItem.deleteMany(w);
    await prisma.return.deleteMany(w);
    await prisma.deliveryMutation.deleteMany(w);
    await prisma.invoicePayment.deleteMany({ where: { invoice: { tenantId } } });
    await prisma.invoiceItem.deleteMany(w);
    await prisma.invoice.deleteMany(w);
    await prisma.orderRevision.deleteMany(w);
    await prisma.orderItem.deleteMany(w);
    await prisma.order.deleteMany(w);
    await prisma.customer.deleteMany(w);
    await prisma.product.deleteMany(w);
    await prisma.user.deleteMany(w);
    await prisma.tenant.delete({ where: { id: tenantId } });
  }

  /** A `qa-b1595-*` tenant with an admin, an Acme buyer and two products at $10. */
  async function tenant() {
    tenantSeq += 1;
    const slug = assertTestTenant(`qa-b1595-${RUN}-${tenantSeq}`, "edit-credit-floor.db.spec.ts");
    const tenantId = (await prisma.tenant.create({ data: { slug, name: `b1595 ${slug}` } })).id;
    createdTenantIds.push(tenantId);
    const user = async (tag: string, role: string) =>
      (
        await prisma.user.create({
          data: {
            email: `${tag}-${slug}@example.invalid`,
            username: `${tag}-${slug}`,
            role: role as any,
            tenantId,
          },
        })
      ).id;
    const buyer = await user("c", "CUSTOMER");
    const admin = await user("a", "TENANT_ADMIN");
    const customer = await prisma.customer.create({
      data: { userId: buyer, businessName: "Acme Retail", contactName: "Tester", tenantId },
    });
    const product = (tag: string) =>
      prisma.product.create({
        data: { name: `${tag} ${slug}`, unit: "ea", pricePerUnit: 10, currentStock: 100, tenantId },
      });
    const [pA, pB] = [await product("A"), await product("B")];
    const principal = {
      sub: admin,
      username: `admin-${slug}`,
      role: "TENANT_ADMIN",
      status: "ACTIVE",
      forcePasswordChange: false,
      tenantId,
      tenantSlug: slug,
    } as JwtPayload;
    return { tenantId, slug, customerId: customer.id, pA, pB, principal };
  }

  /**
   * The decision's C1 fixture: a DELIVERED office order, A 10 x $10 (delivered 3, so the delivered floor lets the cut to
   * 3 through) and B 10 x $10 (delivered 10); its SENT invoice (total 200); CN1 ISSUED $40 citing invoice line A, qty 4.
   */
  async function seedDelivered() {
    const t = await tenant();
    const { tenantId } = t;
    const order = await prisma.order.create({
      data: { customerId: t.customerId, status: "DELIVERED", subtotal: 200, total: 200, tenantId },
    });
    const delivered = (productId: string) => (productId === t.pA.id ? 3 : 10);
    const lines: { id: string; productId: string; name: string }[] = [];
    for (const p of [t.pA, t.pB]) {
      const li = await prisma.orderItem.create({
        data: {
          tenantId,
          orderId: order.id,
          productId: p.id,
          status: "DELIVERED",
          qty: 10,
          deliveredQty: delivered(p.id),
          invoicedQty: 10,
          unitPrice: 10,
          subtotal: 100,
        },
      });
      lines.push({ id: li.id, productId: p.id, name: p.name });
      await prisma.deliveryMutation.create({
        data: {
          tenantId,
          orderId: order.id,
          orderItemId: li.id,
          productId: p.id,
          routeRunStopId: null,
          driverId: null,
          type: "DELIVERED",
          quantityDelivered: delivered(p.id),
          note: OFFICE_MARKED_NOTE,
        },
      });
    }
    await tenantCtx.run(tenantId, () =>
      prisma.$transaction((tx) =>
        applyStockMovements(
          tx,
          tenantId,
          lines.map((l) => ({
            productId: l.productId,
            type: MovementType.SALE,
            quantity: -10,
            reference: orderStockReference(order.id),
            notes: "CREATE",
          })),
        ),
      ),
    );
    const invoice = await prisma.invoice.create({
      data: {
        tenantId,
        customerId: t.customerId,
        orderId: order.id,
        invoiceNumber: `INV-B1595-${RUN}-${tenantSeq}`,
        status: "SENT",
        subtotal: 200,
        total: 200,
        items: {
          create: lines.map((l) => ({
            tenantId,
            orderItemId: l.id,
            productId: l.productId,
            description: l.name,
            qty: 10,
            unitPrice: 10,
            subtotal: 100,
          })),
        } as any,
      },
    });
    const invLineA = await prisma.invoiceItem.findFirstOrThrow({
      where: { invoiceId: invoice.id, orderItemId: lines[0].id },
    });
    const cn1 = await prisma.creditNote.create({
      data: {
        tenantId,
        customerId: t.customerId,
        invoiceId: invoice.id,
        creditNoteNumber: `CN-B1595-${RUN}-${tenantSeq}`,
        amount: 40,
        status: "ISSUED",
        items: { create: [{ tenantId, invoiceItemId: invLineA.id, qty: 4, amount: 40 }] },
      },
      include: { items: true },
    });
    return { ...t, order, lineA: lines[0], invoice, invLineA, cn1 };
  }
  type Delivered = Awaited<ReturnType<typeof seedDelivered>>;

  /** The admin's per-line edit through the real order door. */
  const setA = (s: Delivered, qty: number) =>
    tenantCtx.run(s.tenantId, () =>
      orders.updateOrderItems(
        s.order.id,
        { replaceAll: false, items: [{ id: s.lineA.id, qty }] },
        s.principal,
      ),
    );

  it("REG-B1595 C1: order door: a staff cut of a credited line below its credited qty is 409 ORDER_EDIT_BELOW_CREDIT, nothing written", async () => {
    const s = await seedDelivered();

    // Red (today): the cut goes through: 200, total 130, CN1 citing a deleted invoice line.
    const got = await outcome(setA(s, 3));

    expect(got).not.toBe("resolved");
    expect(got).toMatchObject({
      status: 409,
      body: {
        code: API_ERROR_CODES.ORDER_EDIT_BELOW_CREDIT,
        invoiceId: s.invoice.id,
        invoiceItemId: s.invLineA.id,
        orderItemId: s.lineA.id,
        creditNoteId: s.cn1.id,
        credited: { qty: 4, amount: 40 },
        next: { qty: 3, subtotal: 30 },
      },
    });
    // Nothing written: the order line, the invoice total, the invoice line and the credit's citation all stand.
    const lineA = await prisma.orderItem.findUniqueOrThrow({ where: { id: s.lineA.id } });
    expect(Number(lineA.qty)).toBe(10);
    const inv = await prisma.invoice.findUniqueOrThrow({ where: { id: s.invoice.id } });
    expect(Number(inv.total)).toBe(200);
    expect(inv.status).toBe("SENT");
    const stored = await prisma.invoiceItem.findUnique({ where: { id: s.invLineA.id } });
    expect(stored).not.toBeNull();
    expect(Number(stored!.qty)).toBe(10);
    const cnItem = await prisma.creditNoteItem.findUniqueOrThrow({
      where: { id: s.cn1.items[0].id },
    });
    expect(cnItem.invoiceItemId).toBe(s.invLineA.id);
  }, 120_000);

  it("REG-B1595 C3: an increase on a delivered order passes while the customer has an open CARD request on an older invoice (and a credit note on the line)", async () => {
    const s = await seedDelivered();
    const older = await prisma.invoice.create({
      data: {
        tenantId: s.tenantId,
        customerId: s.customerId,
        invoiceNumber: `INV-B1595-${RUN}-${tenantSeq}-OLD`,
        status: "SENT",
        subtotal: 50,
        total: 50,
        createdAt: new Date(Date.now() - 7 * 86_400_000),
      },
    });
    await prisma.buyerPaymentRequest.create({
      data: {
        tenantId: s.tenantId,
        customerId: s.customerId,
        invoiceId: older.id,
        kind: "CARD",
        status: "PENDING",
        amount: 50,
      },
    });

    // Guard: an increase is never judged by the floor, and no open card request blocks an order edit.
    const got = await outcome(setA(s, 12));

    expect(got).toBe("resolved");
    const lineA = await prisma.orderItem.findUniqueOrThrow({ where: { id: s.lineA.id } });
    expect(Number(lineA.qty)).toBe(12);
  }, 120_000);

  it("REG-B1536: turn an issued invoice back to draft, then remove a line that an unapplied credit note of 150.00 cites: 409 reason CREDIT, total unchanged", async () => {
    const t = await tenant();
    const invoice = await prisma.invoice.create({
      data: {
        tenantId: t.tenantId,
        customerId: t.customerId,
        invoiceNumber: `INV-B1536-${RUN}-${tenantSeq}`,
        status: "SENT",
        subtotal: 200,
        total: 200,
        items: {
          create: [
            [t.pA, 15],
            [t.pB, 5],
          ].map(([p, qty]: any) => ({
            tenantId: t.tenantId,
            productId: p.id,
            description: p.name,
            qty,
            unitPrice: 10,
            subtotal: qty * 10,
          })),
        } as any,
      },
      include: { items: true },
    });
    const l1 = invoice.items.find((i) => i.productId === t.pA.id)!;
    const l2 = invoice.items.find((i) => i.productId === t.pB.id)!;
    await prisma.creditNote.create({
      data: {
        tenantId: t.tenantId,
        customerId: t.customerId,
        invoiceId: invoice.id,
        creditNoteNumber: `CN-B1536-${RUN}-${tenantSeq}`,
        amount: 150,
        status: "ISSUED",
        items: { create: [{ tenantId: t.tenantId, invoiceItemId: l1.id, qty: 15, amount: 150 }] },
      },
    });
    const run = <T>(fn: () => Promise<T>) => tenantCtx.run(t.tenantId, fn);
    await run(() => invoicesService.revertInvoiceToDraft(invoice.id));

    // Red (today): the save goes through: 200, the total drops to 50.00 and the note still stands.
    const got = await outcome(
      run(() =>
        invoicesService.update(
          invoice.id,
          {
            items: [
              { id: l2.id, productId: t.pB.id, description: t.pB.name, qty: 5, unitPrice: 10 },
            ],
          } as any,
          t.principal,
        ),
      ),
    );

    expect(got).not.toBe("resolved");
    expect(got).toMatchObject({
      status: 409,
      body: { code: API_ERROR_CODES.INVOICE_EDIT_REFUSED, reason: "CREDIT" },
    });
    const after = await prisma.invoice.findUniqueOrThrow({
      where: { id: invoice.id },
      include: { items: true },
    });
    expect(after.status).toBe("DRAFT");
    expect(Number(after.total)).toBe(200);
    expect(after.items.map((i) => i.id).sort()).toEqual([l1.id, l2.id].sort());
  }, 120_000);
});
