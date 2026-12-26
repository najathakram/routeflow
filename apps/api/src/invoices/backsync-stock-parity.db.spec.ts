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

import { Logger } from "@nestjs/common";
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
import { ReturnsService } from "../returns/returns.service";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { applyStockMovements } from "../inventory/stock-movements";
import { recordPackChange } from "../products/pack-history";
import { orderStockReference, settleStockForEdit } from "../orders/order-stock";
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
  let returnsService: ReturnsService;
  const createdTenantIds: string[] = [];

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();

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
        {
          provide: RouteFlowGateway,
          // Any emit is a no-op (the invoice and return services each emit their own events).
          useValue: new Proxy(
            {},
            {
              get: (_t, prop) =>
                prop === "then" || typeof prop === "symbol" ? undefined : jest.fn(),
            },
          ),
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
    returnsService = module.get(ReturnsService);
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
    await prisma.returnItem.deleteMany({ where: { tenantId } });
    await prisma.return.deleteMany({ where: { tenantId } });
    await prisma.deliveryMutation.deleteMany({ where: { tenantId } });
    await prisma.invoiceItem.deleteMany({ where: { tenantId } });
    await prisma.invoice.deleteMany({ where: { tenantId } });
    await prisma.orderRevision.deleteMany({ where: { tenantId } });
    await prisma.orderItem.deleteMany({ where: { tenantId } });
    await prisma.order.deleteMany({ where: { tenantId } });
    await prisma.routeRunStop.deleteMany({ where: { tenantId } });
    await prisma.routeStop.deleteMany({ where: { tenantId } });
    await prisma.routeRun.deleteMany({ where: { tenantId } });
    await prisma.route.deleteMany({ where: { tenantId } });
    await prisma.customer.deleteMany({ where: { tenantId } });
    await prisma.product.deleteMany({ where: { tenantId } });
    await prisma.user.deleteMany({ where: { tenantId } });
    await prisma.tenant.delete({ where: { id: tenantId } });
  }

  /**
   * A DELIVERED order (no route stop) for 10 x product A at $5, delivered in full (a DELIVERED evidence row), whose
   * create settled -10 (A's counter 100 -> 90), and the DRAFT invoice the delivery left for review, billing all 10.
   * Variants (R-611, R-612):
   *  - `stockA`: A's counter before the create settle.
   *  - `status` + `deliveredQty`: PARTIALLY_DELIVERED / REFUSED / PENDING, or a short delivery. The evidence row carries
   *    `deliveredQty` (PARTIAL when short, REFUSED when the order was refused).
   *  - `evidence: false`: an office-marked delivery, no DeliveryMutation row.
   *  - `route: true`: the order rode a route stop (`routeRunStopId`), as a stop close leaves it.
   *  - `billQty`: what the draft bills for A (the delivered reconcile bills the delivered quantity).
   *  - `withB`: a second line, 5 x B with a stored d=0, settled -5 and billed on the same draft.
   */
  async function seedDeliveredWithDraft(
    label: string,
    opts: {
      stockA?: number;
      status?: "DELIVERED" | "PARTIALLY_DELIVERED" | "REFUSED" | "PENDING";
      deliveredQty?: number;
      evidence?: boolean;
      route?: boolean;
      billQty?: number;
      withB?: boolean;
    } = {},
  ) {
    const { stockA = 100, status = "DELIVERED", deliveredQty = 10, evidence = true } = opts;
    const billQty = opts.billQty ?? 10;
    const slug = freshTenantSlug(label);
    const tenant = await prisma.tenant.create({ data: { slug, name: `B1530 ${slug}` } });
    createdTenantIds.push(tenant.id);
    const tenantId = tenant.id;
    const user = await prisma.user.create({
      data: { email: `${slug}@example.invalid`, username: slug, role: "CUSTOMER", tenantId },
    });
    const staff = await prisma.user.create({
      data: {
        email: `staff-${slug}@example.invalid`,
        username: `staff-${slug}`,
        role: "OPERATOR",
        tenantId,
      },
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
      data: { name: `A ${slug}`, unit: "ea", pricePerUnit: 5, currentStock: stockA, tenantId },
    });
    const pB = await prisma.product.create({
      data: { name: `B ${slug}`, unit: "ea", pricePerUnit: 4, currentStock: 50, tenantId },
    });
    let routeRunStopId: string | null = null;
    if (opts.route) {
      const route = await prisma.route.create({ data: { name: `B1530 ${slug}`, tenantId } });
      const run = await prisma.routeRun.create({
        data: { routeId: route.id, status: "COMPLETED", scheduledDate: new Date(), tenantId },
      });
      const routeStop = await prisma.routeStop.create({
        data: { routeId: route.id, customerId: customer.id, stopNumber: 1, tenantId },
      });
      const runStop = await prisma.routeRunStop.create({
        data: {
          routeRunId: run.id,
          routeStopId: routeStop.id,
          customerId: customer.id,
          stopNumber: 1,
          status: "COMPLETED",
          tenantId,
        },
      });
      routeRunStopId = runStop.id;
    }
    const order = await prisma.order.create({
      data: { customerId: customer.id, status, subtotal: 50, total: 50, routeRunStopId, tenantId },
    });
    const lineStatus =
      status === "PENDING" || status === "REFUSED"
        ? "PENDING"
        : status === "DELIVERED" && deliveredQty >= 10
          ? "DELIVERED"
          : "PARTIAL";
    const line = await prisma.orderItem.create({
      data: {
        orderId: order.id,
        productId: pA.id,
        status: lineStatus,
        qty: 10,
        deliveredQty,
        unitPrice: 5,
        subtotal: 50,
        invoicedQty: billQty,
        tenantId,
      },
    });
    if (evidence)
      await prisma.deliveryMutation.create({
        data: {
          tenantId,
          orderId: order.id,
          orderItemId: line.id,
          productId: pA.id,
          type: status === "REFUSED" ? "REFUSED" : deliveredQty >= 10 ? "DELIVERED" : "PARTIAL",
          quantityDelivered: deliveredQty,
        },
      });
    const lineB = opts.withB
      ? await prisma.orderItem.create({
          data: {
            orderId: order.id,
            productId: pB.id,
            status: lineStatus,
            qty: 5,
            deliveredQty: 0,
            unitPrice: 4,
            subtotal: 20,
            invoicedQty: 5,
            tenantId,
          },
        })
      : null;
    // The order's own create settle: SALE rows of -10 (and -5) through the one writer.
    const sale = (productId: string, quantity: number) => ({
      productId,
      type: MovementType.SALE,
      quantity,
      reference: orderStockReference(order.id),
      notes: "CREATE",
    });
    await tenantCtx.run(tenantId, () =>
      prisma.$transaction((tx) =>
        applyStockMovements(tx, tenantId, [sale(pA.id, -10), ...(lineB ? [sale(pB.id, -5)] : [])]),
      ),
    );
    const invoice = await prisma.invoice.create({
      data: {
        tenantId,
        customerId: customer.id,
        orderId: order.id,
        invoiceNumber: `INV-B1530-${RUN_SUFFIX}-${tenantSeq}`,
        status: "DRAFT",
        subtotal: billQty * 5 + (lineB ? 20 : 0),
        total: billQty * 5 + (lineB ? 20 : 0),
      },
    });
    const item = await prisma.invoiceItem.create({
      data: {
        tenantId,
        invoiceId: invoice.id,
        productId: pA.id,
        orderItemId: line.id,
        description: "A",
        qty: billQty,
        unitPrice: 5,
        subtotal: billQty * 5,
      },
    });
    const itemB = lineB
      ? await prisma.invoiceItem.create({
          data: {
            tenantId,
            invoiceId: invoice.id,
            productId: pB.id,
            orderItemId: lineB.id,
            description: "B",
            qty: 5,
            unitPrice: 4,
            subtotal: 20,
          },
        })
      : null;
    const actor = { sub: staff.id, role: "OPERATOR", tenantId } as unknown as JwtPayload;
    return { tenantId, order, line, lineB, invoice, item, itemB, pA, pB, staff, actor };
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

  type Seeded = Awaited<ReturnType<typeof seedDeliveredWithDraft>>;
  /** The invoice edit, by an OPERATOR (the actor the back-sync's SALE rows name). */
  const edit = (s: Seeded, items: unknown[]) =>
    tenantCtx.run(s.tenantId, () =>
      invoicesService.update(s.invoice.id, { items } as any, s.actor),
    );
  /** The back-sync alone (a pre-delivery draft is a locked mirror, so the invoice rows are changed directly first). */
  const backSync = (s: Seeded) =>
    tenantCtx.run(s.tenantId, () => invoicesService.recomputeOrderFromInvoices(s.order.id));
  /** A staff return of `qty` x A, approved and received with restock (the real ReturnsService). */
  const receivedReturn = async (s: Seeded, qty: number) => {
    const ret: any = await tenantCtx.run(s.tenantId, () =>
      returnsService.create(
        {
          orderId: s.order.id,
          reason: "CUSTOMER_REFUSED",
          items: [{ productId: s.pA.id, orderItemId: s.line.id, qty }],
        },
        s.staff.id,
        "OPERATOR",
      ),
    );
    await tenantCtx.run(s.tenantId, () => returnsService.approve(ret.id));
    await tenantCtx.run(s.tenantId, () =>
      returnsService.receive(ret.id, s.staff.id, { restock: true }),
    );
  };
  /** Σ of a product's RETURN rows. */
  const returnedOf = async (productId: string) =>
    (
      await prisma.stockMovement.findMany({ where: { productId, type: MovementType.RETURN } })
    ).reduce((sum, r) => sum + Number(r.quantity), 0);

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

  it("pin: a cut below what was delivered is refused 409 LINE_ALREADY_DELIVERED and credits nothing (B1659 R2: the whole sale's one DRAFT; delivered goods go through a return)", async () => {
    const s = await seedDeliveredWithDraft("c");
    const err: any = await edit(s, [
      { id: s.item.id, productId: s.pA.id, description: "A", qty: 8, unitPrice: 5 },
    ]).catch((e) => e);
    expect(err?.getResponse?.()).toMatchObject({ code: "LINE_ALREADY_DELIVERED" });
    const inv = await prisma.invoiceItem.findUnique({ where: { id: s.item.id } });
    expect(Number(inv!.qty)).toBe(10); // nothing written
    expect(await stockOf(s.order.id, s.pA.id)).toEqual({ sum: -10, onHand: 90 });
  });

  it("pin: an unchanged save writes no stock row", async () => {
    const s = await seedDeliveredWithDraft("d");
    await edit(s, [{ id: s.item.id, productId: s.pA.id, description: "A", qty: 10, unitPrice: 5 }]);
    const rows = await prisma.stockMovement.count({ where: { tenantId: s.tenantId } });
    expect(rows).toBe(1);
  });

  // R-611 (pc-6 MED): the ruling's guards, each pinned by a case its mutant turns red.
  it("pin (allowOversell): with no spare stock the raise still settles; the counter goes negative and the invoice saves", async () => {
    const s = await seedDeliveredWithDraft("e", { stockA: 10 }); // on-hand 0 after the create settle
    await edit(s, [{ id: s.item.id, productId: s.pA.id, description: "A", qty: 12, unitPrice: 5 }]);
    const inv = await prisma.invoiceItem.findUnique({ where: { id: s.item.id } });
    expect(Number(inv!.qty)).toBe(12);
    expect(Number((await prisma.orderItem.findUnique({ where: { id: s.line.id } }))!.qty)).toBe(12);
    expect(await stockOf(s.order.id, s.pA.id)).toEqual({ sum: -12, onHand: -2 });
    const rows = await prisma.stockMovement.findMany({
      where: { productId: s.pA.id, reference: orderStockReference(s.order.id) },
      orderBy: { createdAt: "asc" },
    });
    expect(rows.map((r) => r.notes)).toEqual(["CREATE", "EDIT"]); // the order edit's own marker
    expect(rows[1].performedById).toBe(s.staff.id); // R-612 NIT: the invoice editor is the movement's actor
  });

  it("pin (booked floor): on an office-DELIVERED order, dropping a line whose stored d=0 credits nothing (the goods left)", async () => {
    const s = await seedDeliveredWithDraft("f", { evidence: false, withB: true });
    await edit(s, [{ id: s.item.id, productId: s.pA.id, description: "A", qty: 10, unitPrice: 5 }]);
    const b = await prisma.orderItem.findUnique({ where: { id: s.lineB!.id } });
    expect(b!.status).toBe("CANCELLED"); // the back-sync's orphan cancel ran
    expect(await stockOf(s.order.id, s.pB.id)).toEqual({ sum: -5, onHand: 45 });
  });

  it("R-611 (B692): a raise on an office-DELIVERED order stamps what left, so the order edit's cut after a demotion credits nothing", async () => {
    const s = await seedDeliveredWithDraft("h", { evidence: false }); // office-marked: d=10, no evidence row
    await edit(s, [{ id: s.item.id, productId: s.pA.id, description: "A", qty: 12, unitPrice: 5 }]);
    // Wrong value before the stamp: d stays 10 while 12 left.
    const raised = await prisma.orderItem.findUnique({ where: { id: s.line.id } });
    expect(Number(raised!.deliveredQty)).toBe(12);
    // A demotion, then the order edit's own settle cutting the line to 10 (the settle updateOrderItems runs).
    await prisma.order.update({
      where: { id: s.order.id },
      data: { status: "PARTIALLY_DELIVERED" },
    });
    await tenantCtx.run(s.tenantId, () =>
      prisma.$transaction(async (tx) => {
        const held = await tx.orderItem.findMany({ where: { orderId: s.order.id } });
        await settleStockForEdit(
          { logger: new Logger("b1530"), tenantId: s.tenantId },
          tx,
          { id: s.order.id, status: "PARTIALLY_DELIVERED" },
          held,
          held.map((l) => ({ ...l, qty: 10 })),
        );
      }),
    );
    expect(await stockOf(s.order.id, s.pA.id)).toEqual({ sum: -12, onHand: 88 });
  });

  // R-612 (pc-7 MED), SA pick (a) (IF-1S decision record sections 13 / 13a): after delivery (DELIVERED, REFUSED) a
  // back-sync books increases and never credits. Shipped goods come back only through a Return or an explicit "came
  // back" correction, never as a side effect of saving a draft. PARTIALLY_DELIVERED is still active and credits.
  it("REG-B1530 R-612: a route order closed at 6 of 10, a return of 4 received, then an unchanged draft save: no SALE row, RETURN +4 only", async () => {
    const s = await seedDeliveredWithDraft("i", { route: true, deliveredQty: 6, billQty: 6 });
    await receivedReturn(s, 4);
    await edit(s, [{ id: s.item.id, productId: s.pA.id, description: "A", qty: 6, unitPrice: 5 }]);
    // Wrong value before the pick: a SALE EDIT of +4 on top of the return (on-hand 98).
    expect(await stockOf(s.order.id, s.pA.id)).toEqual({ sum: -10, onHand: 94 });
    expect(await returnedOf(s.pA.id)).toBe(4);
  });

  it("REG-B1530 R-612: the REFUSED twin, a route order refused at the door, a return of 10 received, then a draft save: RETURN +10 only", async () => {
    const s = await seedDeliveredWithDraft("j", {
      route: true,
      status: "REFUSED",
      deliveredQty: 0,
      billQty: 0,
    });
    await receivedReturn(s, 10);
    await edit(s, [{ id: s.item.id, productId: s.pA.id, description: "A", qty: 0, unitPrice: 5 }]);
    // Wrong value before the pick: a SALE EDIT of +10 on top of the return (on-hand 110).
    expect(await stockOf(s.order.id, s.pA.id)).toEqual({ sum: -10, onHand: 100 });
    expect(await returnedOf(s.pA.id)).toBe(10);
  });

  it("REG-B1530 R-612: a route order closed at 6 of 10, its draft saved before any return: no stock row", async () => {
    const s = await seedDeliveredWithDraft("k", { route: true, deliveredQty: 6, billQty: 6 });
    await edit(s, [{ id: s.item.id, productId: s.pA.id, description: "A", qty: 6, unitPrice: 5 }]);
    // Wrong value before the pick: a SALE EDIT of +4 (on-hand 94).
    expect(await stockOf(s.order.id, s.pA.id)).toEqual({ sum: -10, onHand: 90 });
  });

  it("REG-B1530 R-612: a non-route DELIVERED order, delivered 6 of 10, draft cut to 8: no stock row", async () => {
    const s = await seedDeliveredWithDraft("l", { deliveredQty: 6 });
    await edit(s, [{ id: s.item.id, productId: s.pA.id, description: "A", qty: 8, unitPrice: 5 }]);
    expect(Number((await prisma.orderItem.findUnique({ where: { id: s.line.id } }))!.qty)).toBe(8);
    // Wrong value before the pick: a SALE EDIT of +2 (on-hand 92).
    expect(await stockOf(s.order.id, s.pA.id)).toEqual({ sum: -10, onHand: 90 });
  });

  it("pin (PARTIALLY_DELIVERED, pc-6): an active order with 6 of 10 delivered, cut 10 to 8, credits the 2 still in the house", async () => {
    const s = await seedDeliveredWithDraft("g", { status: "PARTIALLY_DELIVERED", deliveredQty: 6 });
    await edit(s, [{ id: s.item.id, productId: s.pA.id, description: "A", qty: 8, unitPrice: 5 }]);
    expect(Number((await prisma.orderItem.findUnique({ where: { id: s.line.id } }))!.qty)).toBe(8);
    expect(await stockOf(s.order.id, s.pA.id)).toEqual({ sum: -8, onHand: 92 });
  });

  // R-611 rescoped by the pick: before hand-over (PENDING, nothing delivered) a back-sync still credits. The draft of
  // a pre-delivery order is a locked mirror, so this runs the back-sync directly after the invoice rows change. A
  // pre-delivery CUT never reaches the rewrite (coverage needs every line billed to its full qty before delivery), so
  // only the orphan cancel can credit there.
  it("pin: before hand-over, an orphan cancel credits its pieces back (PENDING, B dropped from the invoice: B sum 0)", async () => {
    const s = await seedDeliveredWithDraft("m", {
      status: "PENDING",
      deliveredQty: 0,
      evidence: false,
      withB: true,
    });
    await prisma.invoiceItem.delete({ where: { id: s.itemB!.id } });
    await backSync(s);
    expect((await prisma.orderItem.findUnique({ where: { id: s.lineB!.id } }))!.status).toBe(
      "CANCELLED",
    );
    expect(await stockOf(s.order.id, s.pB.id)).toEqual({ sum: 0, onHand: 50 });
  });

  // Characterisation, NOT a fix (the pick's point 4): the back-sync still rewrites the line to what was billed, and the
  // return cap counts the line's qty (`soldQtyForProduct`). A short line rewritten 10 -> 6 still takes a return of the 4
  // (4 <= 6), so that ordering ends right. A refused line rewritten 10 -> 0 takes no return at all: on-hand stays 10 LOW
  // (never high, never double) until staff correct it. Its own bug row; not fixed here.
  it("characterisation: a route order closed at 6 of 10, draft saved first, then a return of 4 is still taken (RETURN +4)", async () => {
    const s = await seedDeliveredWithDraft("o", { route: true, deliveredQty: 6, billQty: 6 });
    await edit(s, [{ id: s.item.id, productId: s.pA.id, description: "A", qty: 6, unitPrice: 5 }]);
    expect(Number((await prisma.orderItem.findUnique({ where: { id: s.line.id } }))!.qty)).toBe(6);
    await receivedReturn(s, 4);
    expect(await stockOf(s.order.id, s.pA.id)).toEqual({ sum: -10, onHand: 94 });
  });

  it("REG-B1531 a refused route order, draft saved first, then a return of 10 is taken (on-hand back to 100)", async () => {
    const s = await seedDeliveredWithDraft("p", {
      route: true,
      status: "REFUSED",
      deliveredQty: 0,
      billQty: 0,
    });
    await edit(s, [{ id: s.item.id, productId: s.pA.id, description: "A", qty: 0, unitPrice: 5 }]);
    const line = await prisma.orderItem.findUnique({ where: { id: s.line.id } });
    expect({ qty: Number(line!.qty), status: line!.status }).toEqual({ qty: 0, status: "PENDING" });
    // B1531: the cap holds the order's shelf gap (10 booked out, 0 on the lowered line), so the goods come back.
    // Before the fix: 400 "Return qty exceeds what is left on this line: 0." and on-hand stayed at 90.
    await receivedReturn(s, 10);
    expect(await stockOf(s.order.id, s.pA.id)).toMatchObject({ onHand: 100 });
  });

  describe("W-3008: the product's pack changed after the sale", () => {
    /** 10 sold at pack `from`; the pack is now `to`; the draft invoice's line holds `billed`. */
    async function packMoved(from: number | null, to: number | null, billed: number) {
      const s = await seedDeliveredWithDraft("pack");
      await prisma.product.update({ where: { id: s.pA.id }, data: { unitsPerBox: from } });
      await tenantCtx.run(s.tenantId, () =>
        prisma.$transaction(async (tx) => {
          await recordPackChange(tx, { tenantId: s.tenantId, productId: s.pA.id, to });
          await tx.product.update({ where: { id: s.pA.id }, data: { unitsPerBox: to } });
        }),
      );
      await prisma.invoiceItem.update({ where: { id: s.item.id }, data: { unitsPerBox: billed } });
      return s;
    }
    const byEdit = (s: Seeded, qty = 10) =>
      edit(s, [{ id: s.item.id, productId: s.pA.id, description: "A", qty, unitPrice: 6 }]);
    const byBulkPrice = (s: Seeded) =>
      tenantCtx.run(s.tenantId, () =>
        invoicesService.applyPriceAdjustment(s.invoice.id, {
          items: [{ itemId: s.item.id, newUnitPrice: 6 }],
          scope: "SINGLE",
        }),
      );
    const onHand = async (s: Seeded) => (await stockOf(s.order.id, s.pA.id)).onHand;

    it.each([
      ["packs of 24, now singles, the invoice edit [-140]", 24, null, byEdit],
      ["packs of 24, now singles, the bulk price [-140]", 24, null, byBulkPrice],
      ["singles, now a pack of 24, the invoice edit", null, 24, byEdit],
      ["singles, now a pack of 24, the bulk price", null, 24, byBulkPrice],
    ])("only a price change moves no stock: %s", async (_name, from, to, change) => {
      const s = await packMoved(from, to, 24);
      await change(s);
      const line = await prisma.orderItem.findUniqueOrThrow({ where: { id: s.line.id } });
      expect([Number(line.unitPrice), Number(line.subtotal)]).toEqual([6, 60]);
      expect(await onHand(s)).toBe(90);
    });

    it("singles, now a pack of 24: a raise of 2 on the invoice takes 2 [42]", async () => {
      const s = await packMoved(null, 24, 24);
      await byEdit(s, 12);
      expect(await onHand(s)).toBe(88);
    });
  });
});
