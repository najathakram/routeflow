/**
 * B1594 (NEW-A, B1593 decision 2026-12-02), real Postgres, with a REAL OrdersService over a REAL InvoicesService: an
 * admin's edit of a delivered order restates its SENT invoice, and the draft rebuild re-creates the edited line under a
 * new id (`rebuildKeptItems`, FN-4). The credit-note items and return items that cited the old id must follow it to the
 * invoice's live line, or the credit-note door forgets the old credit and lets a second one past the line (A4, A5).
 *
 * The switch (`invoice_edit_moves_stock`) reads "unset" for every tenant here, as a live tenant does today.
 *
 * Collected only by jest.db.config.js. SAFETY: throwaway `qa-b1594-<run>-<n>` tenants approved by `assertTestTenant`;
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
import { AuditService } from "../audit/audit.service";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { applyStockMovements } from "../inventory/stock-movements";
import { OrdersService } from "./orders.service";
import { orderStockReference } from "./order-stock";
import { OFFICE_MARKED_NOTE } from "./office-evidence-completion";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);
let tenantSeq = 0;
let cnSeq = 0;

describeDb("B1594: credits and returns follow a re-created invoice line, real Postgres", () => {
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let invoicesService: InvoicesService;
  /** A REAL credit-note door (the one under test in A5), in its own module: the orders module's is a stub. */
  let creditNotes: CreditNotesService;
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
            // R-738: the refund mint is not under test here; the claimed Return.refundAmount is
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
    const cnModule = await Test.createTestingModule({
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
            reserveNext: jest.fn().mockImplementation(async () => `CN-B1594-${RUN}-${++cnSeq}`),
          },
        },
      ],
    }).compile();
    creditNotes = cnModule.get(CreditNotesService);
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
      logger: new Logger("b1594-orders"),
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
      featureConfig: {
        getEffectiveMode: async () => "unset",
      },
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
    await prisma.creditNoteItem.deleteMany(w);
    await prisma.creditNote.deleteMany(w);
    await prisma.regulatedSalesLedger.deleteMany(w);
    await prisma.auditLog.deleteMany(w);
    await prisma.stockMovement.deleteMany(w);
    await prisma.returnItem.deleteMany(w);
    await prisma.return.deleteMany(w);
    await prisma.deliveryMutation.deleteMany(w);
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

  /**
   * The decision's fixture: a DELIVERED office order, A 10 x $10 and B 10 x $10, each with an office DELIVERED row. A was
   * delivered 8 (the order door refuses a cut below the delivered figure, `assertQtyNotBelowDelivered`, so the admin's
   * cut to 8 bills what left) and B 10; its SENT invoice (total 200), CN1 ISSUED with one item {line A, qty 2, $20}, and one live return item
   * citing line A, qty 1.
   * B1600 `deposit`: the same lines on a PENDING deposit-collect order (nothing delivered, no evidence rows) and its
   * SENT 50% deposit mirror, the invoice `reconcileOrderDraftInvoice` rebuilds on every order edit.
   */
  async function seed(opts: { deposit?: boolean } = {}) {
    tenantSeq += 1;
    const slug = assertTestTenant(
      `qa-b1594-${RUN}-${tenantSeq}`,
      "credit-line-identity.db.spec.ts",
    );
    const tenantId = (await prisma.tenant.create({ data: { slug, name: `b1594 ${slug}` } })).id;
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
    const order = await prisma.order.create({
      data: {
        customerId: customer.id,
        status: opts.deposit ? "PENDING" : "DELIVERED",
        subtotal: 200,
        total: 200,
        tenantId,
      },
    });
    const delivered = (productId: string) => (opts.deposit ? 0 : productId === pA.id ? 8 : 10);
    const lines: { id: string; productId: string; name: string }[] = [];
    for (const p of [pA, pB]) {
      const li = await prisma.orderItem.create({
        data: {
          tenantId,
          orderId: order.id,
          productId: p.id,
          status: opts.deposit ? "PENDING" : "DELIVERED",
          qty: 10,
          deliveredQty: delivered(p.id),
          invoicedQty: 10,
          unitPrice: 10,
          subtotal: 100,
        },
      });
      lines.push({ id: li.id, productId: p.id, name: p.name });
      if (opts.deposit) continue; // nothing has left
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
        customerId: customer.id,
        orderId: order.id,
        invoiceNumber: `INV-B1594-${RUN}-${tenantSeq}`,
        status: "SENT",
        subtotal: 200,
        total: 200,
        ...(opts.deposit ? { depositPercent: 50 } : {}),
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
        customerId: customer.id,
        invoiceId: invoice.id,
        creditNoteNumber: `CN-B1594-${RUN}-S${tenantSeq}`,
        amount: 20,
        status: "ISSUED",
        items: { create: [{ tenantId, invoiceItemId: invLineA.id, qty: 2, amount: 20 }] },
      },
      include: { items: true },
    });
    const ret: any = await prisma.return.create({
      data: {
        tenantId,
        orderId: order.id,
        customerId: customer.id,
        reason: "DAMAGED",
        status: "APPROVED",
        returnNumber: `RTN-B1594-${RUN}-${tenantSeq}`,
        items: {
          create: [
            {
              tenantId,
              productId: pA.id,
              qty: 1,
              sourceOrderId: order.id,
              sourceOrderItemId: lines[0].id,
              sourceInvoiceItemId: invLineA.id,
            },
          ],
        },
      } as any,
      include: { items: true },
    });
    const principal = {
      sub: admin,
      username: `admin-${slug}`,
      role: "TENANT_ADMIN",
      status: "ACTIVE",
      forcePasswordChange: false,
      tenantId,
      tenantSlug: slug,
    } as JwtPayload;
    return {
      tenantId,
      customerId: customer.id,
      order,
      lineA: lines[0],
      lineB: lines[1],
      invoice,
      invLineA,
      cnItemId: cn1.items[0].id,
      returnItemId: ret.items[0].id as string,
      principal,
    };
  }
  type Seeded = Awaited<ReturnType<typeof seed>>;

  /** The admin's per-line edit through the real order door: A 10 to 12 (B1626: a credited line only goes up). */
  const raiseA = (s: Seeded) =>
    tenantCtx.run(s.tenantId, () =>
      orders.updateOrderItems(
        s.order.id,
        { replaceAll: false, items: [{ id: s.lineA.id, qty: 12 }] },
        s.principal,
      ),
    );
  const liveLineA = (s: Seeded) =>
    prisma.invoiceItem.findFirstOrThrow({
      where: { invoiceId: s.invoice.id, orderItemId: s.lineA.id },
    });

  it("REG-B1594 NEW-A live order door: a delivered order's credited line raised 10 to 12 by an admin: the credit-note item and the return item cite the invoice's live line for that order line", async () => {
    const s = await seed();
    await raiseA(s);
    const live = await liveLineA(s);
    expect(Number(live.qty)).toBe(12); // the edit reached the invoice
    expect(live.id).not.toBe(s.invLineA.id); // the row is still re-created (FN-4)
    const cnItem = await prisma.creditNoteItem.findUniqueOrThrow({ where: { id: s.cnItemId } });
    const retItem = await prisma.returnItem.findUniqueOrThrow({ where: { id: s.returnItemId } });
    // wrong value: both still cite the deleted id
    expect({ cn: cnItem.invoiceItemId, ret: retItem.sourceInvoiceItemId }).toEqual({
      cn: live.id,
      ret: live.id,
    });
  }, 90_000);

  it("REG-B1594 NEW-A: after that edit a second credit note for 11 units of A on the invoice is refused CREDIT_NOTE_OVER_HEADROOM", async () => {
    const s = await seed();
    await raiseA(s);
    const live = await liveLineA(s);
    const second = tenantCtx.run(s.tenantId, () =>
      creditNotes.create({
        customerId: s.customerId,
        invoiceId: s.invoice.id,
        amount: 110,
        items: [{ invoiceItemId: live.id, amount: 110, qty: 11 }],
      } as any),
    );
    // remaining 10 units / $100 ($20 prior on a $120 line). Wrong value: accepted (the prior credit cites a deleted id)
    await expect(second).rejects.toMatchObject({
      response: expect.objectContaining({
        code: "CREDIT_NOTE_OVER_HEADROOM",
        message: expect.stringContaining("prior credits (20)"),
      }),
    });
  }, 90_000);

  it("REG-B1595 M1 (R-1412): the floor follows a re-created line: edit 1 hands A's credit to its successor (#4890); the invoice back to draft, a cut of the successor below that credit is 409 CREDIT (B1536), nothing written", async () => {
    const s = await seed();
    await raiseA(s); // edit 1: A 10 to 12, the line re-created, the credit and the return re-cited (B1594)
    const live = await liveLineA(s);
    const lineB = await prisma.invoiceItem.findFirstOrThrow({
      where: { invoiceId: s.invoice.id, NOT: { id: live.id } },
    });
    const run = <T>(fn: () => Promise<T>) => tenantCtx.run(s.tenantId, fn);
    // The order door does not cut A: A is on a DELIVERED order with a live return, so the delivered
    // lock answers first. The draft door can: the SENT invoice (no payments) goes back to DRAFT.
    await run(() => invoicesService.revertInvoiceToDraft(s.invoice.id));
    // B1659 (#5111): a whole-sale draft with delivery evidence is refused first, LINE_ALREADY_DELIVERED, before the floor
    // is read. This test is about the floor, so the order carries no delivery evidence (an office "mark delivered" writes
    // none); the guard then stands aside and the floor answers.
    await prisma.deliveryMutation.deleteMany({ where: { tenantId: s.tenantId } });
    const before = await prisma.invoice.findUniqueOrThrow({ where: { id: s.invoice.id } });

    // edit 2: the successor cut 12 to 1, below the 2 the credit note and the 1 the return took from it (both now cite it)
    const second = run(() =>
      invoicesService.update(
        s.invoice.id,
        {
          items: [
            {
              id: live.id,
              productId: live.productId,
              description: live.description,
              qty: 1,
              unitPrice: 10,
            },
            {
              id: lineB.id,
              productId: lineB.productId,
              description: lineB.description,
              qty: Number(lineB.qty),
              unitPrice: Number(lineB.unitPrice),
            },
          ],
        } as any,
        s.principal,
      ),
    );
    await expect(second).rejects.toMatchObject({
      status: 409,
      response: expect.objectContaining({ code: "INVOICE_EDIT_REFUSED", reason: "CREDIT" }),
    });

    // nothing written: the successor row, its citations and the invoice total are as edit 1 left them
    const after = await liveLineA(s);
    expect({ id: after.id, qty: Number(after.qty) }).toEqual({ id: live.id, qty: 12 });
    const cnItem = await prisma.creditNoteItem.findUniqueOrThrow({ where: { id: s.cnItemId } });
    const retItem = await prisma.returnItem.findUniqueOrThrow({ where: { id: s.returnItemId } });
    expect({ cn: cnItem.invoiceItemId, ret: retItem.sourceInvoiceItemId }).toEqual({
      cn: live.id,
      ret: live.id,
    });
    const inv = await prisma.invoice.findUniqueOrThrow({ where: { id: s.invoice.id } });
    expect(Number(inv.total)).toBe(Number(before.total));
  }, 90_000);

  it("REG-B1600 live order door: a deposit-collect order with a credited line A, edited on line B, keeps the credit citing A, and a second credit for A's full subtotal is refused CREDIT_NOTE_OVER_HEADROOM", async () => {
    const s = await seed({ deposit: true });
    await tenantCtx.run(s.tenantId, () =>
      orders.updateOrderItems(
        s.order.id,
        { replaceAll: false, items: [{ id: s.lineB.id, qty: 8 }] },
        s.principal,
      ),
    );
    const live = await liveLineA(s);
    const liveB = await prisma.invoiceItem.findFirstOrThrow({
      where: { invoiceId: s.invoice.id, orderItemId: s.lineB.id },
    });
    expect(Number(liveB.qty)).toBe(8); // the edit reached the deposit mirror
    const cnItem = await prisma.creditNoteItem.findUniqueOrThrow({ where: { id: s.cnItemId } });
    const retItem = await prisma.returnItem.findUniqueOrThrow({ where: { id: s.returnItemId } });
    // wrong value before B1600: both cite the deleted id (the reconcile rotated A too)
    expect({ cn: cnItem.invoiceItemId, ret: retItem.sourceInvoiceItemId }).toEqual({
      cn: live.id,
      ret: live.id,
    });
    expect(live.id).toBe(s.invLineA.id); // A is kept as the same row, not re-created and re-pointed
    const second = tenantCtx.run(s.tenantId, () =>
      creditNotes.create({
        customerId: s.customerId,
        invoiceId: s.invoice.id,
        amount: 100,
        items: [{ invoiceItemId: live.id, amount: 100, qty: 10 }],
      } as any),
    );
    // $20 prior on A's $100 line: $80 left. Wrong value before B1600: accepted
    await expect(second).rejects.toMatchObject({
      response: expect.objectContaining({ code: "CREDIT_NOTE_OVER_HEADROOM" }),
    });
  }, 90_000);
});
