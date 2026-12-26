/**
 * IF-1S PR 2 (decision 2026-12-01, "Failing tests: PR 2 — engine"), real Postgres, with a REAL OrdersService over a REAL
 * InvoicesService and ReturnsService: an invoice-led sale's shipped line is billed down ("kept": no stock row) or corrected
 * ("came back": one SALE row returns the pieces), a DELIVERED line with no delivered figure is refused, and DELIVERED joins
 * the correction lock class when the decider can answer CORRECT there (R-681).
 *
 * The switch (`invoice_edit_moves_stock`) is on through the orders service's own `featureConfig` read (a registered mode-only
 * row, off for every tenant until the owner turns it on), per tenant; the "switch off" cases read "unset", which is what every live tenant reads today.
 *
 * Every case ends with the per-order parity the ledger script cannot see: Σ the order's SALE rows (`ORDER:<orderId>`) per
 * product = -Σ pieces of max(qty, deliveredQty) over its lines, and the replayed request moves nothing.
 *
 * Collected only by jest.db.config.js. SAFETY: throwaway `qa-if1s2-<run>-<n>` tenants approved by `assertTestTenant`;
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
import { AUDIT_ACTIONS } from "../audit/audit-actions.constant";
import { INVOICE_EDIT_MOVES_STOCK_KEY } from "../invoices/invoice-led";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { applyStockMovements } from "../inventory/stock-movements";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { OrdersService } from "./orders.service";
import { PickupCompleteService } from "./counter-sale/pickup-complete.service";
import { orderStockReference } from "./order-stock";
import { OFFICE_MARKED_NOTE } from "./office-evidence-completion";
import { InlineReturnsService } from "../returns/inline-returns.service";
import { InlineReturnsQuoteService } from "../returns/inline-returns-quote.service";
import { IdempotencyService } from "../common/idempotency.service";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);
let tenantSeq = 0;

describeDb("IF-1S PR 2: invoice-led edits of shipped lines, real Postgres", () => {
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let invoicesService: InvoicesService;
  let returnsService: ReturnsService;
  let orders: any;
  const createdTenantIds: string[] = [];
  /** The tenants whose switch reads "on" (every other tenant reads "unset", as a live tenant does today). */
  const switchOn = new Set<string>();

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
    returnsService = module.get(ReturnsService);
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
      logger: new Logger("if1s-pr2-orders"),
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
        getEffectiveMode: async (tenantId: string, key: string) =>
          key === INVOICE_EDIT_MOVES_STOCK_KEY && switchOn.has(tenantId) ? "on" : "unset",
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
    await prisma.regulatedSalesLedger.deleteMany(w);
    await prisma.auditLog.deleteMany(w);
    await prisma.stockMovement.deleteMany(w);
    await prisma.returnItem.deleteMany(w);
    await prisma.return.deleteMany(w);
    await prisma.deliveryMutation.deleteMany(w);
    await prisma.invoicePayment.deleteMany(w);
    await prisma.creditNoteItem.deleteMany(w);
    await prisma.creditNote.deleteMany(w);
    await prisma.invoiceItem.deleteMany(w);
    await prisma.invoice.deleteMany(w);
    await prisma.orderRevision.deleteMany(w);
    await prisma.orderItem.deleteMany(w);
    await prisma.order.deleteMany(w);
    await prisma.customer.deleteMany(w);
    await prisma.productUnit.deleteMany(w);
    await prisma.product.deleteMany(w);
    await prisma.policyValue.deleteMany(w);
    await prisma.user.deleteMany(w);
    await prisma.tenant.delete({ where: { id: tenantId } });
  }

  /**
   * A DELIVERED office sale (no route) of 10 x A at $5, its SENT invoice billing every line, and the create settle's SALE
   * rows through the one writer. Variants:
   *  - `on`: the switch (default on);
   *  - `dA`: A's delivered figure (default 10, with an office DELIVERED row); 0 = a legacy line with no figure and no row;
   *  - `qA`: A's quantity (default 10); with `dA` above it, an over-delivered line (a later cut below what left);
   *  - `partial`: the order is PARTIALLY_DELIVERED and a line delivered short of its qty is PARTIAL;
   *  - `withB`: a second line, 5 x B at $4, delivered `withB.d` (an office row when d > 0);
   *  - `paid`: a CASH payment on the invoice.
   */
  async function seed(
    opts: {
      on?: boolean;
      dA?: number;
      qA?: number;
      partial?: boolean;
      withB?: { d: number };
      paid?: number;
      /** R-738: no invoice rows at all (an invoiced order whose invoice was deleted): the never-invoiced refund branch */
      noInvoice?: boolean;
      /** R-812: a second line of product A (its own qty, delivered and unit price), after line A */
      secondLineA?: { q: number; d: number; price: number };
      /** W-2146 O1e: the COUNTED figure of line A's office evidence row (default: the delivered figure). Below dA it is a stamped surplus, not extras. */
      counted?: number;
      /**
       * W-2537 gate 5: a store-pickup order in the shape the buyer left it: CONFIRMED, fulfillPath PICKUP, nothing delivered,
       * its SALE rows taken at create, a DRAFT invoice. The hand-over is then the real `PickupCompleteService`, not a seeded
       * DELIVERED row (`dA` is ignored).
       */
      pickup?: boolean;
    } = {},
  ) {
    tenantSeq += 1;
    const slug = assertTestTenant(`qa-if1s2-${RUN}-${tenantSeq}`, "invoice-led-edit.db.spec.ts");
    const tenantId = (await prisma.tenant.create({ data: { slug, name: `if1s2 ${slug}` } })).id;
    createdTenantIds.push(tenantId);
    if (opts.on !== false) switchOn.add(tenantId);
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
    const users = {
      TENANT_ADMIN: await user("a", "TENANT_ADMIN"),
      OPERATOR: await user("o", "OPERATOR"),
      DRIVER: await user("d", "DRIVER"),
    };
    const customer = await prisma.customer.create({
      data: { userId: buyer, businessName: "Acme Retail", contactName: "Tester", tenantId },
    });
    const product = (tag: string, price: number, stock: number) =>
      prisma.product.create({
        data: {
          name: `${tag} ${slug}`,
          unit: "ea",
          pricePerUnit: price,
          currentStock: stock,
          tenantId,
        },
      });
    const pA = await product("A", 5, 100);
    const pB = await product("B", 4, 50);
    const pC = await product("C", 5, 40);
    const dA = opts.pickup ? 0 : (opts.dA ?? 10);
    const lines = [
      { product: pA, qty: opts.qA ?? 10, price: 5, d: dA, e: opts.counted ?? dA },
      ...(opts.secondLineA
        ? [
            {
              product: pA,
              qty: opts.secondLineA.q,
              price: opts.secondLineA.price,
              d: opts.secondLineA.d,
            },
          ]
        : []),
      ...(opts.withB ? [{ product: pB, qty: 5, price: 4, d: opts.withB.d }] : []),
    ];
    const total = lines.reduce((s, l) => s + l.qty * l.price, 0);
    const order = await prisma.order.create({
      data: {
        customerId: customer.id,
        status: opts.pickup ? "CONFIRMED" : opts.partial ? "PARTIALLY_DELIVERED" : "DELIVERED",
        ...(opts.pickup ? { fulfillPath: "PICKUP" as const } : {}),
        subtotal: total,
        total,
        tenantId,
      },
    });
    const items: { id: string }[] = [];
    for (const l of lines) {
      const li = await prisma.orderItem.create({
        data: {
          tenantId,
          orderId: order.id,
          productId: l.product.id,
          status: opts.pickup ? "PENDING" : opts.partial && l.d < l.qty ? "PARTIAL" : "DELIVERED",
          qty: l.qty,
          deliveredQty: l.d,
          invoicedQty: opts.noInvoice ? 0 : l.qty,
          unitPrice: l.price,
          subtotal: l.qty * l.price,
        },
      });
      items.push(li);
      if (((l as { e?: number }).e ?? l.d) > 0)
        await prisma.deliveryMutation.create({
          data: {
            tenantId,
            orderId: order.id,
            orderItemId: li.id,
            productId: l.product.id,
            routeRunStopId: null,
            driverId: null,
            type: "DELIVERED",
            quantityDelivered: (l as { e?: number }).e ?? l.d,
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
            productId: l.product.id,
            type: MovementType.SALE,
            quantity: -Math.max(l.qty, l.d), // booked = max(qty, delivered), as the engine books it
            reference: orderStockReference(order.id),
            notes: "CREATE",
          })),
        ),
      ),
    );
    const invoice = opts.noInvoice
      ? null
      : await prisma.invoice.create({
          data: {
            tenantId,
            customerId: customer.id,
            orderId: order.id,
            invoiceNumber: `INV-IF1S2-${RUN}-${tenantSeq}`,
            status: opts.pickup ? "DRAFT" : "SENT",
            subtotal: total,
            total,
            items: {
              create: lines.map((l, k) => ({
                tenantId,
                orderItemId: items[k].id,
                productId: l.product.id,
                description: l.product.name,
                qty: l.qty,
                unitPrice: l.price,
                subtotal: l.qty * l.price,
              })),
            } as any,
          },
        });
    if (opts.paid && invoice)
      await prisma.invoicePayment.create({
        data: {
          tenantId,
          invoiceId: invoice.id,
          amount: opts.paid.toFixed(2),
          method: "CASH",
          status: "PAID",
        } as any,
      });
    const principal = (role: keyof typeof users): JwtPayload =>
      ({
        sub: users[role],
        username: `${role.toLowerCase()}-${slug}`,
        role,
        status: "ACTIVE",
        forcePasswordChange: false,
        tenantId,
        tenantSlug: slug,
      }) as JwtPayload;
    const baseline = await prisma.stockMovement.count({ where: { tenantId } });
    return {
      tenantId,
      order,
      lineA: items[0],
      lineB: items[1],
      invoice,
      pA,
      pB,
      pC,
      users,
      principal,
      baseline,
    };
  }
  type Seeded = Awaited<ReturnType<typeof seed>>;

  const edit = (s: Seeded, items: unknown[], role: "TENANT_ADMIN" | "OPERATOR" = "TENANT_ADMIN") =>
    tenantCtx.run(s.tenantId, () =>
      orders.updateOrderItems(s.order.id, { replaceAll: false, items }, s.principal(role)),
    );
  /** Every stock row written since the seed (the create settle's rows excluded). */
  const newRows = async (s: Seeded) =>
    (
      await prisma.stockMovement.findMany({
        where: { tenantId: s.tenantId },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      })
    ).slice(s.baseline);
  const onHand = async (productId: string) =>
    Number((await prisma.product.findUniqueOrThrow({ where: { id: productId } })).currentStock);
  const lineOf = (id: string) => prisma.orderItem.findUniqueOrThrow({ where: { id } });
  const invoiceQtyOf = async (s: Seeded, productId: string) =>
    (await prisma.invoiceItem.findMany({ where: { invoiceId: s.invoice!.id, productId } })).reduce(
      (sum, it) => sum + Number(it.qty),
      0,
    );

  /** Σ SALE rows of `ORDER:<orderId>` per product = -Σ max(qty, deliveredQty) over the order's lines (pieces: no packs here). */
  async function expectParity(s: Seeded) {
    const lines = await prisma.orderItem.findMany({ where: { orderId: s.order.id } });
    const sales = await prisma.stockMovement.findMany({
      where: { tenantId: s.tenantId, reference: orderStockReference(s.order.id), type: "SALE" },
    });
    const products = new Set([...lines.map((l) => l.productId!), ...sales.map((m) => m.productId)]);
    for (const p of products) {
      const booked = lines
        .filter((l) => l.productId === p)
        .reduce((sum, l) => sum + Math.max(Number(l.qty), Number(l.deliveredQty ?? 0)), 0);
      const sold = sales
        .filter((m) => m.productId === p)
        .reduce((sum, m) => sum + Number(m.quantity), 0);
      expect({ product: p, sold }).toEqual({ product: p, sold: 0 - booked }); // 0 - 0 is 0, never -0
    }
  }
  /** The same request again: whatever it answers, it moves nothing and parity still holds. */
  async function expectReplayMovesNothing(s: Seeded, items: unknown[], role?: "TENANT_ADMIN") {
    const before = (await newRows(s)).length;
    await edit(s, items, role).catch(() => undefined);
    expect((await newRows(s)).length).toBe(before);
    await expectParity(s);
  }
  const conflictCode = (code: string) =>
    expect.objectContaining({ status: 409, response: expect.objectContaining({ code }) });

  // --- kept / came back on a cut -------------------------------------------------------------------------------------

  it("shipped 10, bill 8, kept: 200, 0 stock rows, qty 8, delivered 10, on-hand 90, invoice restated to 8 in the tx", async () => {
    const s = await seed();
    const items = [{ id: s.lineA.id, qty: 8, billOnly: true }];
    await edit(s, items); // today: 409 LINE_ALREADY_DELIVERED
    expect(await newRows(s)).toEqual([]);
    const a = await lineOf(s.lineA.id);
    expect({ qty: Number(a.qty), d: Number(a.deliveredQty) }).toEqual({ qty: 8, d: 10 });
    expect(await onHand(s.pA.id)).toBe(90);
    expect(await invoiceQtyOf(s, s.pA.id)).toBe(8);
    const inv = await prisma.invoice.findUniqueOrThrow({ where: { id: s.invoice!.id } });
    expect({ status: inv.status, total: Number(inv.total) }).toEqual({ status: "SENT", total: 40 });
    await expectParity(s);
    await expectReplayMovesNothing(s, items);
  }, 90_000);

  it("shipped 10, bill 8, came back (admin): one SALE row of +2, delivered 8, order.line-corrected, on-hand 92", async () => {
    const s = await seed();
    const items = [{ id: s.lineA.id, qty: 8, correctDelivered: true }];
    await edit(s, items); // today: 409 (REOPEN_FIRST copy)
    const rows = await newRows(s);
    expect(rows.map((r) => ({ p: r.productId, type: r.type, q: Number(r.quantity) }))).toEqual([
      { p: s.pA.id, type: "SALE", q: 2 },
    ]);
    expect(Number((await lineOf(s.lineA.id)).deliveredQty)).toBe(8);
    expect(await onHand(s.pA.id)).toBe(92);
    expect(
      await prisma.auditLog.count({
        where: { tenantId: s.tenantId, action: AUDIT_ACTIONS.ORDER_LINE_CORRECTED },
      }),
    ).toBe(1);
    expect(await invoiceQtyOf(s, s.pA.id)).toBe(8);
    await expectParity(s);
    await expectReplayMovesNothing(s, items);
  }, 90_000);

  // B1590 (decision 2026-12-02, O1): a came-back cut after a kept cut returns only the cut pieces; the kept 2 stay out.
  const lineCorrectedDeltas = async (s: Seeded) =>
    (
      await prisma.auditLog.findMany({
        where: { tenantId: s.tenantId, action: AUDIT_ACTIONS.ORDER_LINE_CORRECTED },
        orderBy: { createdAt: "asc" },
      })
    ).map((r) => (r.meta as any).stockDeltaPieces);
  const officeRowsOf = async (s: Seeded) =>
    (await prisma.deliveryMutation.findMany({ where: { orderItemId: s.lineA.id } })).reduce(
      (sum, m) => sum + Number(m.quantityDelivered ?? 0),
      0,
    );

  it("REG-B1590: shipped 10, kept to 8, then came back to 6: one SALE row of +2, delivered 8, office rows 8, on-hand 92, invoice bills 6, replay moves nothing", async () => {
    const s = await seed();
    await edit(s, [{ id: s.lineA.id, qty: 8, billOnly: true }]);
    const items = [{ id: s.lineA.id, qty: 6, correctDelivered: true }];
    await edit(s, items);
    const rows = await newRows(s);
    expect(rows.map((r) => ({ p: r.productId, type: r.type, q: Number(r.quantity) }))).toEqual([
      { p: s.pA.id, type: "SALE", q: 2 }, // wrong value: q 4
    ]);
    const a = await lineOf(s.lineA.id);
    expect({ qty: Number(a.qty), d: Number(a.deliveredQty) }).toEqual({ qty: 6, d: 8 }); // wrong value: d 6
    expect(await officeRowsOf(s)).toBe(8);
    expect(await onHand(s.pA.id)).toBe(92); // wrong value: 94
    expect(await invoiceQtyOf(s, s.pA.id)).toBe(6);
    expect(await lineCorrectedDeltas(s)).toEqual([2]); // wrong value: [4]
    await expectParity(s);
    await expectReplayMovesNothing(s, items);
  }, 90_000);

  it("W-2581 guard: on the order door a quantity of 0 with came back still changes nothing", async () => {
    const s = await seed({ withB: { d: 5 } });
    await edit(s, [{ id: s.lineA.id, qty: 0, correctDelivered: true }]);
    expect(await newRows(s)).toEqual([]);
    const a = await lineOf(s.lineA.id);
    expect({ qty: Number(a.qty), d: Number(a.deliveredQty) }).toEqual({ qty: 10, d: 10 });
    expect(await onHand(s.pA.id)).toBe(90);
  }, 90_000);

  it("REG-B1590 pin: kept to 8, then the line taken off with deliveredTo 0: one +10 row, delivered 0", async () => {
    const s = await seed({ withB: { d: 5 } });
    await edit(s, [{ id: s.lineA.id, qty: 8, billOnly: true }]);
    await edit(s, [{ id: s.lineA.id, action: "CANCEL", deliveredTo: 0 }]);
    const rows = await newRows(s);
    expect(rows.map((r) => ({ p: r.productId, type: r.type, q: Number(r.quantity) }))).toEqual([
      { p: s.pA.id, type: "SALE", q: 10 },
    ]);
    expect(Number((await lineOf(s.lineA.id)).deliveredQty)).toBe(0);
    expect(await onHand(s.pA.id)).toBe(100);
    expect(await lineCorrectedDeltas(s)).toEqual([10]);
    await expectParity(s);
  }, 90_000);

  it("guard: shipped 10, cut to 8 with neither mark: 409, 0 rows (old clients)", async () => {
    const s = await seed();
    await expect(edit(s, [{ id: s.lineA.id, qty: 8 }])).rejects.toEqual(
      conflictCode("LINE_ALREADY_DELIVERED"),
    );
    expect(await newRows(s)).toEqual([]);
    await expectParity(s);
  }, 90_000);

  it("guard: came back sent by a caller who may not restock (operator): 409, never a +2 row", async () => {
    const s = await seed();
    await issuedEditBy(s, "admins"); // W-2915: staff may restock by default; this business chose admins only
    await expect(
      edit(s, [{ id: s.lineA.id, qty: 8, correctDelivered: true }], "OPERATOR"),
    ).rejects.toMatchObject({ status: 409 });
    expect(await newRows(s)).toEqual([]);
    await expectParity(s);
  }, 90_000);

  // --- IF-2c (R-1158): who may correct an invoice-led sale follows the tenant's issued-invoice edit policy ----------------

  /** The tenant's `invoicing.issuedEditBy` row, and the operator's switched-off permission groups. */
  async function issuedEditBy(
    s: Seeded,
    value: "admins" | "admins-and-finance",
    deniedGroups: string[] = [],
  ) {
    await prisma.policyValue.create({
      data: {
        tenantId: s.tenantId,
        key: "invoicing.issuedEditBy",
        scopeType: "TENANT",
        value,
        reason: "IF-2c spec",
      },
    });
    await prisma.user.update({
      where: { id: s.users.OPERATOR },
      data: { deniedPermissionGroups: deniedGroups as any },
    });
  }

  it("R-1158: admins-and-finance, operator holding Finance: kept cut 10 to 8 is 200, qty 8, invoice 8, 0 stock rows", async () => {
    const s = await seed();
    await issuedEditBy(s, "admins-and-finance");
    const items = [{ id: s.lineA.id, qty: 8, billOnly: true }];
    await edit(s, items, "OPERATOR"); // before the fix: 409 (LOCKED ROLE: the admin-only predicate)
    expect(await newRows(s)).toEqual([]);
    const a = await lineOf(s.lineA.id);
    expect({ qty: Number(a.qty), d: Number(a.deliveredQty) }).toEqual({ qty: 8, d: 10 });
    expect(await invoiceQtyOf(s, s.pA.id)).toBe(8);
    await expectParity(s);
  }, 90_000);

  it("R-1158: admins-and-finance, operator holding Finance: the order read says CORRECT, as the admin's does", async () => {
    const s = await seed();
    await issuedEditBy(s, "admins-and-finance");
    const modeAs = async (role: "TENANT_ADMIN" | "OPERATOR") => {
      const o: any = await tenantCtx.run(s.tenantId, () =>
        orders.findOne(s.order.id, s.principal(role)),
      );
      return o.lineItems.find((l: { id: string }) => l.id === s.lineA.id).lineEditMode;
    };
    expect({ admin: await modeAs("TENANT_ADMIN"), op: await modeAs("OPERATOR") }).toEqual({
      admin: "CORRECT",
      op: "CORRECT",
    }); // before the fix: op LOCKED
  }, 90_000);

  it("R-1158 guard: admins-and-finance, operator with Finance switched off: 409, 0 rows", async () => {
    const s = await seed();
    await issuedEditBy(s, "admins-and-finance", ["FINANCE"]);
    await expect(
      edit(s, [{ id: s.lineA.id, qty: 8, billOnly: true }], "OPERATOR"),
    ).rejects.toMatchObject({ status: 409 });
    expect(await newRows(s)).toEqual([]);
    await expectParity(s);
  }, 90_000);

  // --- W-2915: staff correct a sale by default (Orders or Invoices), an admin switches one person off -------------------

  /** The one return writer, real, for a save that carries `inlineReturn`. */
  const returnWriter = () => {
    const numbering = new NumberingService(prisma);
    const ledger = new RegulatedLedgerService(prisma);
    const gateway = { emitCreditNoteCreated: jest.fn(), emitCreditNoteVoided: jest.fn() };
    const systemConfig: any = { get: async () => null, getAll: async () => ({}) };
    return Object.assign(Object.create(InlineReturnsService.prototype), {
      prisma,
      gateway,
      ledger,
      creditNotes: Object.assign(Object.create(CreditNotesService.prototype), {
        prisma,
        gateway,
        ledger,
        numbering,
        commissionEngine: { syncInvoiceCommissionSafe: async () => undefined },
        logger: new Logger("w2915-cn"),
      }),
      numbering,
      addonService: { hasAddon: async () => true },
      quoteService: new InlineReturnsQuoteService(prisma, systemConfig),
      idempotency: new IdempotencyService(),
    });
  };
  const deny = (s: Seeded, denied: string[]) =>
    prisma.user.update({
      where: { id: s.users.OPERATOR },
      data: { deniedPermissionGroups: denied as any },
    });
  const moved = async (s: Seeded) =>
    (await newRows(s)).map((r) => Number(r.quantity)).sort((x, y) => x - y);

  it("W-2915: Orders only staff take a line off with 0 delivered on record: stock given back as for an admin", async () => {
    const s = await seed({ dA: 0, withB: { d: 0 } });
    await deny(s, ["FINANCE"]);
    await edit(s, [{ id: s.lineA.id, action: "CANCEL", deliveredTo: 0 }], "OPERATOR");
    expect(await moved(s)).toEqual([10]);
    expect(await onHand(s.pA.id)).toBe(100);
    await expectParity(s);
  }, 90_000);

  it("W-2915: Orders only staff swap a product: take off and add in one save", async () => {
    const s = await seed({ withB: { d: 5 } });
    await deny(s, ["FINANCE"]);
    const items = [
      { id: s.lineA.id, action: "CANCEL", deliveredTo: 0 },
      { productId: s.pC.id, qty: 10, unitPrice: 5 },
    ];
    await edit(s, items, "OPERATOR");
    expect(await moved(s)).toEqual([-10, 10]);
    await expectParity(s);
  }, 90_000);

  it("guard: switched off: the delivered line is locked", async () => {
    const s = await seed();
    await deny(s, ["ISSUED_EDIT"]);
    await expect(
      edit(s, [{ id: s.lineA.id, qty: 8, billOnly: true }], "OPERATOR"),
    ).rejects.toMatchObject({ status: 409 });
    expect(await newRows(s)).toEqual([]);
  }, 90_000);

  // Switched off counts on the order page too (owner 12-26): nothing there may change the sent invoice.
  const SWITCHED_OFF = "You can't change sent invoices. Ask an admin for help.";
  const invoiceNow = async (s: Seeded) => {
    const i = await prisma.invoice.findUniqueOrThrow({ where: { id: s.invoice!.id } });
    return [Number(i.total), i.status];
  };
  const editWith = (s: Seeded, dto: Record<string, unknown>) =>
    tenantCtx.run(s.tenantId, () =>
      orders.updateOrderItems(s.order.id, { replaceAll: false, ...dto }, s.principal("OPERATOR")),
    );
  const RAISES = [
    ["a raise of a billed line", (s: Seeded) => [{ id: s.lineA.id, qty: 12 }]],
    ["an added line", (s: Seeded) => [{ productId: s.pC.id, qty: 3, unitPrice: 5 }]],
  ] as const;

  it.each(RAISES)(
    "W-2915: switched off: %s on a sent sale is not saved",
    async (_n, items) => {
      const s = await seed();
      await deny(s, ["ISSUED_EDIT"]);
      const before = await invoiceNow(s);
      await expect(edit(s, items(s), "OPERATOR")).rejects.toMatchObject({ message: SWITCHED_OFF });
      expect(await invoiceNow(s)).toEqual(before);
      expect(await newRows(s)).toEqual([]);
    },
    90_000,
  );

  it.each(RAISES)(
    "guard: switch on: %s saves and the sent invoice follows",
    async (_n, items) => {
      const s = await seed();
      const [before] = await invoiceNow(s);
      await edit(s, items(s), "OPERATOR");
      expect(Number((await invoiceNow(s))[0])).toBeGreaterThan(Number(before));
    },
    90_000,
  );

  it("guard: an admin's raise on a sent sale saves", async () => {
    const s = await seed();
    await edit(s, [{ productId: s.pC.id, qty: 3, unitPrice: 5 }]);
    expect((await invoiceNow(s))[0]).toBe(65);
  }, 90_000);

  it("guard: switched off: a note on the order saves and the sent invoice is as it was", async () => {
    const s = await seed();
    await deny(s, ["ISSUED_EDIT"]);
    const before = await invoiceNow(s);
    await editWith(s, { items: [], orderNotes: "back door" });
    expect(await invoiceNow(s)).toEqual(before);
  }, 90_000);

  it("guard: switched off: an order whose invoice is a draft edits as before", async () => {
    const s = await seed();
    await prisma.invoice.update({ where: { id: s.invoice!.id }, data: { status: "DRAFT" } });
    await deny(s, ["ISSUED_EDIT"]);
    await edit(s, [{ productId: s.pC.id, qty: 3, unitPrice: 5 }], "OPERATOR");
    expect(await moved(s)).toEqual([-3]);
  }, 90_000);

  /** A CONFIRMED pickup order whose invoice was sent before the goods left: an edit turns that invoice back to draft. */
  const sentPending = async (denied: string[]) => {
    const s = await seed({ pickup: true });
    await prisma.invoice.update({
      where: { id: s.invoice!.id },
      data: { status: "SENT", sentAt: new Date() },
    });
    await deny(s, denied);
    return s;
  };
  const raisePending = (s: Seeded) =>
    editWith(s, { items: [{ id: s.lineA.id, qty: 12 }], ackSentRevert: true });

  it("W-2915: switched off: an order not yet delivered keeps its sent invoice as sent", async () => {
    const s = await sentPending(["ISSUED_EDIT"]);
    await expect(raisePending(s)).rejects.toMatchObject({ message: SWITCHED_OFF });
    expect(await invoiceNow(s)).toEqual([50, "SENT"]);
    await editWith(s, { items: [], orderNotes: "back door" });
    expect(await invoiceNow(s)).toEqual([50, "SENT"]);
  }, 90_000);

  it("guard: switch on: the same raise on an order not yet delivered saves", async () => {
    const s = await sentPending([]);
    await raisePending(s);
    expect((await invoiceNow(s))[0]).toBe(60);
  }, 90_000);

  it("W-2915: switched off: a sent deposit invoice on an undelivered order is not rewritten", async () => {
    const s = await sentPending(["ISSUED_EDIT"]);
    await prisma.invoice.update({ where: { id: s.invoice!.id }, data: { depositPercent: 50 } });
    await expect(raisePending(s)).rejects.toMatchObject({ message: SWITCHED_OFF });
    expect(await invoiceNow(s)).toEqual([50, "SENT"]);
  }, 90_000);

  /** A DELIVERED invoice-led sale whose sent invoice bills 6 of line A's 10. */
  const partlyBilled = async () => {
    const s = await seed({ withB: { d: 5 } });
    await prisma.orderItem.update({ where: { id: s.lineA.id }, data: { invoicedQty: 6 } });
    await prisma.invoiceItem.updateMany({
      where: { invoiceId: s.invoice!.id, orderItemId: s.lineA.id },
      data: { qty: 6, subtotal: 30 },
    });
    await prisma.invoice.update({
      where: { id: s.invoice!.id },
      data: { subtotal: 50, total: 50 },
    });
    await deny(s, ["ISSUED_EDIT"]);
    return s;
  };
  const billedRows = async (s: Seeded) =>
    (await prisma.invoiceItem.findMany({ where: { invoiceId: s.invoice!.id } }))
      .map((l) => [l.orderItemId, Number(l.qty), Number(l.unitPrice)].join())
      .sort();

  /** The sent invoice's own lines, notes and total. */
  const sentNow = async (s: Seeded) => {
    const inv = await prisma.invoice.findUniqueOrThrow({
      where: { id: s.invoice!.id },
      include: { items: true },
    });
    const rows = inv.items.map((l) => [l.orderItemId, Number(l.qty), Number(l.unitPrice), l.notes]);
    return [inv.status, Number(inv.total), rows.map((r) => r.join()).sort()];
  };
  /** Line A's sent invoice line priced 4.50 under the order's 5.00. */
  const pricedUnder = async (s: Seeded) => {
    await prisma.invoiceItem.updateMany({
      where: { invoiceId: s.invoice!.id, orderItemId: s.lineA.id },
      data: { unitPrice: 4.5, subtotal: 45 },
    });
    await prisma.invoice.update({
      where: { id: s.invoice!.id },
      data: { subtotal: 65, total: 65 },
    });
  };
  const note = (s: Seeded) =>
    tenantCtx.run(s.tenantId, () =>
      orders.updateOrderItems(
        s.order.id,
        { replaceAll: false, items: [], notes: "leave at the door" },
        s.principal("OPERATOR"),
      ),
    );

  it("W-2915: switched off: an order note leaves the sent invoice as it was", async () => {
    const s = await seed({ withB: { d: 5 } });
    await pricedUnder(s);
    await deny(s, ["ISSUED_EDIT"]);
    const before = await sentNow(s);
    await note(s);
    expect(await sentNow(s)).toEqual(before);
  }, 90_000);

  it("W-2915: switched off: a line note on a delivered line leaves the sent invoice as it was", async () => {
    const s = await seed({ withB: { d: 5 } });
    await deny(s, ["ISSUED_EDIT"]);
    const before = await sentNow(s);
    await edit(s, [{ id: s.lineA.id, notes: "side door" }], "OPERATOR");
    expect(await sentNow(s)).toEqual(before);
  }, 90_000);

  it("W-2915: switched off, before delivery: a line note that would reach the sent deposit invoice is not saved", async () => {
    const s = await sentPending(["ISSUED_EDIT"]);
    await prisma.invoice.update({ where: { id: s.invoice!.id }, data: { depositPercent: 50 } });
    const before = await sentNow(s);
    await expect(
      editWith(s, { items: [{ id: s.lineA.id, notes: "side door" }] }),
    ).rejects.toMatchObject({ message: SWITCHED_OFF });
    expect(await sentNow(s)).toEqual(before);
  }, 90_000);

  it("W-2915: switched off, before delivery: a note leaves a sent deposit invoice priced under the order", async () => {
    const s = await sentPending(["ISSUED_EDIT"]);
    switchOn.delete(s.tenantId); // the order-led path: the invoice is rewritten after the commit
    await prisma.invoiceItem.updateMany({
      where: { invoiceId: s.invoice!.id },
      data: { unitPrice: 4.5, subtotal: 45 },
    });
    await prisma.invoice.update({
      where: { id: s.invoice!.id },
      data: { depositPercent: 50, subtotal: 45, total: 45 },
    });
    const before = await sentNow(s);
    await note(s);
    expect(await sentNow(s)).toEqual(before);
  }, 90_000);

  const repeat = (s: Seeded) =>
    tenantCtx.run(s.tenantId, () =>
      orders.replayMergeReconcile(
        s.order.id,
        s.order.customerId,
        undefined,
        s.principal("OPERATOR"),
      ),
    );

  it("W-2915: a repeated request follows the same rule as the first: delivered order", async () => {
    const s = await seed({ withB: { d: 5 } });
    await pricedUnder(s);
    await deny(s, ["ISSUED_EDIT"]);
    const before = await sentNow(s);
    await repeat(s);
    expect(await sentNow(s)).toEqual(before);
  }, 90_000);

  it("W-2915: a repeated request follows the same rule as the first: order not yet delivered", async () => {
    const s = await sentPending(["ISSUED_EDIT"]);
    switchOn.delete(s.tenantId);
    await prisma.invoiceItem.updateMany({
      where: { invoiceId: s.invoice!.id },
      data: { unitPrice: 4.5, subtotal: 45 },
    });
    await prisma.invoice.update({
      where: { id: s.invoice!.id },
      data: { depositPercent: 50, subtotal: 45, total: 45 },
    });
    const before = await sentNow(s);
    await repeat(s);
    expect(await sentNow(s)).toEqual(before);
  }, 90_000);

  it("guard: a repeated request of staff who are not switched off brings the invoice to the order as before", async () => {
    const s = await seed({ withB: { d: 5 } });
    await pricedUnder(s);
    await repeat(s);
    expect((await invoiceNow(s))[0]).toBe(70);
  }, 90_000);

  it("W-2915: switched off: a line billed only on a draft invoice saves", async () => {
    const s = await seed({ withB: { d: 5 } });
    const draft = await prisma.invoice.create({
      data: {
        tenantId: s.tenantId,
        customerId: s.order.customerId,
        orderId: s.order.id,
        invoiceNumber: `INV-D-${s.order.id.slice(0, 8)}`,
        status: "DRAFT",
        dueDate: new Date(),
        subtotal: 20,
        total: 20,
      },
    });
    await prisma.invoiceItem.updateMany({
      where: { invoiceId: s.invoice!.id, orderItemId: s.lineB.id },
      data: { invoiceId: draft.id },
    });
    await prisma.invoice.update({
      where: { id: s.invoice!.id },
      data: { subtotal: 50, total: 50 },
    });
    await deny(s, ["ISSUED_EDIT"]);
    const before = await sentNow(s);
    await edit(s, [{ id: s.lineB.id, qty: 7, correctDelivered: true }], "OPERATOR");
    expect(await sentNow(s)).toEqual(before);
    const line = await prisma.orderItem.findUniqueOrThrow({ where: { id: s.lineB.id } });
    const drafted = await prisma.invoiceItem.findFirstOrThrow({ where: { invoiceId: draft.id } });
    expect([Number(line.qty), Number(drafted.qty)]).toEqual([7, 7]);
  }, 90_000);

  /** Line A on the sent invoice; line B (and a second A line) each on a draft. `fees`: per invoice. */
  const feeSplit = async (fees: number[]) => {
    const two = fees.length === 3;
    const s = await seed({
      withB: { d: 5 },
      ...(two ? { secondLineA: { q: 2, d: 2, price: 5 } } : {}),
    });
    const lines = await prisma.orderItem.findMany({ where: { orderId: s.order.id } });
    const others = lines
      .filter((l) => l.id !== s.lineA.id)
      .sort((a) => (a.id === s.lineB.id ? -1 : 1));
    const ids = [s.invoice!.id];
    for (const [k, line] of others.entries()) {
      const draft = await prisma.invoice.create({
        data: {
          tenantId: s.tenantId,
          customerId: s.order.customerId,
          orderId: s.order.id,
          invoiceNumber: `INV-F${k}-${s.order.id.slice(0, 8)}`,
          status: "DRAFT",
          dueDate: new Date(),
          subtotal: 0,
          total: 0,
        },
      });
      ids.push(draft.id);
      await prisma.invoiceItem.updateMany({
        where: { orderItemId: line.id },
        data: { invoiceId: draft.id },
      });
    }
    for (const [k, id] of ids.entries()) {
      const rows = await prisma.invoiceItem.findMany({ where: { invoiceId: id } });
      const subtotal = rows.reduce((n, r) => n + Number(r.subtotal), 0);
      await prisma.invoice.update({
        where: { id },
        data: { subtotal, shippingFee: fees[k], total: subtotal + fees[k] },
      });
    }
    const fee = fees.reduce((a, b) => a + b, 0);
    const goods = lines.reduce((n, l) => n + Number(l.qty) * Number(l.unitPrice), 0);
    await prisma.order.update({
      where: { id: s.order.id },
      data: { shippingFee: fee, total: goods + fee },
    });
    await deny(s, ["ISSUED_EDIT"]);
    const carried = async () => {
      const of = async (id: string) =>
        Number((await prisma.invoice.findUniqueOrThrow({ where: { id } })).shippingFee ?? 0);
      const order = await prisma.order.findUniqueOrThrow({ where: { id: s.order.id } });
      const [sent, ...drafts] = await Promise.all(ids.map(of));
      return [Number(order.shippingFee), sent, drafts.reduce((a, b) => a + b, 0)];
    };
    return { s, carried };
  };

  it.each([
    ["raised", [0, 0], 7, [7, 0, 7]],
    ["raised over what the sent one carries", [7, 0], 12, [12, 7, 5]],
    ["lowered", [7, 5], 9, [9, 7, 2]],
    ["removed", [0, 7], 0, [0, 0, 0]],
    ["raised with two drafts", [0, 0, 0], 7, [7, 0, 7]],
    ["raised over the sent one with two drafts", [7, 0, 0], 12, [12, 7, 5]],
  ])(
    "W-2915: switched off, delivery fee %s: the drafts carry the change",
    async (_name, fees, fee, expected) => {
      const { s, carried } = await feeSplit(fees);
      const before = await sentNow(s);
      await editWith(s, { items: [], shippingFee: fee });
      expect(await carried()).toEqual(expected);
      expect(await sentNow(s)).toEqual(before);
      await deny(s, []);
      await note(s); // a colleague's next save
      expect(await carried()).toEqual(expected);
    },
    90_000,
  );

  it("W-2915: switched off, partly invoiced: a draft line's change reaches the draft", async () => {
    const s = await seed({ withB: { d: 5 }, secondLineA: { q: 2, d: 2, price: 5 } });
    const draft = await prisma.invoice.create({
      data: {
        tenantId: s.tenantId,
        customerId: s.order.customerId,
        orderId: s.order.id,
        invoiceNumber: `INV-P-${s.order.id.slice(0, 8)}`,
        status: "DRAFT",
        dueDate: new Date(),
        subtotal: 20,
        total: 20,
      },
    });
    await prisma.invoiceItem.updateMany({
      where: { orderItemId: s.lineB.id },
      data: { invoiceId: draft.id },
    });
    const third = await prisma.orderItem.findFirstOrThrow({
      where: { orderId: s.order.id, id: { notIn: [s.lineA.id, s.lineB.id] } },
    });
    await prisma.invoiceItem.deleteMany({ where: { orderItemId: third.id } });
    await prisma.orderItem.update({ where: { id: third.id }, data: { invoicedQty: 0 } });
    await prisma.invoice.update({
      where: { id: s.invoice!.id },
      data: { subtotal: 50, total: 50 },
    });
    await deny(s, ["ISSUED_EDIT"]);
    const before = await sentNow(s);
    await edit(s, [{ id: s.lineB.id, qty: 7, correctDelivered: true }], "OPERATOR");
    expect(await sentNow(s)).toEqual(before);
    const drafted = async () =>
      Number(
        (
          await prisma.invoiceItem.findFirstOrThrow({
            where: { invoiceId: draft.id, orderItemId: s.lineB.id },
          })
        ).qty,
      );
    const first = await drafted();
    await deny(s, []);
    await note(s); // a colleague's next save
    expect([first, await drafted()]).toEqual([7, 7]);
  }, 90_000);

  it("W-2915: switched off, a delivery fee with no draft stays on the order, not billed yet", async () => {
    const s = await seed({ withB: { d: 5 } });
    await deny(s, ["ISSUED_EDIT"]);
    const before = await sentNow(s);
    await editWith(s, { items: [], shippingFee: 7 });
    const order = await prisma.order.findUniqueOrThrow({ where: { id: s.order.id } });
    expect(Number(order.shippingFee)).toBe(7);
    expect(await sentNow(s)).toEqual(before);
  }, 90_000);

  it("W-2915: switched off, a delivery fee below what the sent invoice carries is not saved", async () => {
    const { s, carried } = await feeSplit([7, 5]);
    await expect(editWith(s, { items: [], shippingFee: 3 })).rejects.toMatchObject({
      message: SWITCHED_OFF,
    });
    expect(await carried()).toEqual([12, 7, 5]);
  }, 90_000);

  /** Line A's 10 pieces: 6 on the sent invoice at 4.50 (order price 5.00), 4 on a draft. */
  const splitLine = async () => {
    const s = await seed({ withB: { d: 5 } });
    const draft = await prisma.invoice.create({
      data: {
        tenantId: s.tenantId,
        customerId: s.order.customerId,
        orderId: s.order.id,
        invoiceNumber: `INV-S-${s.order.id.slice(0, 8)}`,
        status: "DRAFT",
        dueDate: new Date(),
        subtotal: 20,
        total: 20,
        items: {
          create: [
            {
              tenantId: s.tenantId,
              orderItemId: s.lineA.id,
              productId: s.pA.id,
              description: "A",
              qty: 4,
              unitPrice: 5,
              subtotal: 20,
            },
          ],
        } as never,
      },
    });
    await prisma.invoiceItem.updateMany({
      where: { invoiceId: s.invoice!.id, orderItemId: s.lineA.id },
      data: { qty: 6, unitPrice: 4.5, subtotal: 27 },
    });
    await prisma.invoice.update({
      where: { id: s.invoice!.id },
      data: { subtotal: 47, total: 47 },
    });
    await deny(s, ["ISSUED_EDIT"]);
    return { s, draft };
  };

  it.each([
    ["a note", null],
    ["more of the line", 12],
    ["less of the line", 8],
  ])(
    "W-2915: switched off, a line shared by a sent and a draft invoice: %s",
    async (_name, qty) => {
      const { s, draft } = await splitLine();
      const before = await sentNow(s);
      const result = await (
        qty === null
          ? note(s)
          : edit(s, [{ id: s.lineA.id, qty, correctDelivered: true }], "OPERATOR")
      ).then(
        () => "saved",
        (e) => e.message,
      );
      expect(await sentNow(s)).toEqual(before);
      const rows = await prisma.invoiceItem.findMany({ where: { invoiceId: draft.id } });
      const line = await prisma.orderItem.findUniqueOrThrow({ where: { id: s.lineA.id } });
      const pieces = rows.reduce((n, r) => n + Number(r.qty), 0);
      // a line shared by two invoices reaches neither, for anyone: a colleague's note gets the same answer
      if (qty === null) {
        await deny(s, []);
        expect(result).toMatch(/can't reach its invoices/);
        await expect(note(s)).rejects.toMatchObject({ message: result });
      }
      expect(rows.map((r) => Number(r.unitPrice))).toEqual([5]);
      expect(6 + pieces).toBeLessThanOrEqual(Number(line.qty));
    },
    90_000,
  );

  it.each(["a delivery fee not on the invoice", "an invoice priced under the order"])(
    "W-2915: staff: two delivered lines, the short one lowered saves (%s)",
    async (shape) => {
      const s = await seed({ withB: { d: 5 } });
      await prisma.orderItem.update({
        where: { id: s.lineA.id },
        data: { deliveredQty: 6, invoicedQty: 6 },
      });
      const unitPrice = shape.startsWith("an invoice") ? 4 : 5;
      await prisma.invoiceItem.updateMany({
        where: { invoiceId: s.invoice!.id, orderItemId: s.lineA.id },
        data: { qty: 6, unitPrice, subtotal: 6 * unitPrice },
      });
      await prisma.invoice.update({
        where: { id: s.invoice!.id },
        data: { subtotal: 20 + 6 * unitPrice, total: 20 + 6 * unitPrice },
      });
      if (unitPrice === 5)
        await prisma.order.update({
          where: { id: s.order.id },
          data: { shippingFee: 7, total: 77 },
        });
      await edit(s, [{ id: s.lineA.id, qty: 6 }], "OPERATOR");
    },
    90_000,
  );

  const cutA = (s: Seeded, qty: number) =>
    edit(s, [{ id: s.lineA.id, qty, correctDelivered: true }], "OPERATOR");

  it("W-2915: switched off: a delivered line cut to what the sent invoice bills saves, the invoice as it was", async () => {
    const s = await partlyBilled();
    const before = await sentNow(s);
    await cutA(s, 6);
    expect(await sentNow(s)).toEqual(before);
  }, 90_000);

  it("W-2915: switched off: a cut below what the sent invoice bills is refused, the invoice as it was", async () => {
    const s = await partlyBilled();
    const before = await sentNow(s);
    await expect(cutA(s, 5)).rejects.toMatchObject({ message: SWITCHED_OFF });
    expect(await sentNow(s)).toEqual(before);
  }, 90_000);

  it("W-2915: switched off: with only a draft invoice a delivered line is corrected as a colleague does", async () => {
    const s = await seed({ withB: { d: 5 } });
    await prisma.invoice.update({
      where: { id: s.invoice!.id },
      data: { status: "DRAFT", sentAt: null },
    });
    await deny(s, ["ISSUED_EDIT"]);
    await cutA(s, 8);
    expect(await invoiceNow(s)).toEqual([60, "DRAFT"]);
  }, 90_000);

  it("W-2915: switched off, partly invoiced sale: an added line saves and the sent invoice is as it was", async () => {
    const s = await partlyBilled();
    const before = [await invoiceNow(s), await billedRows(s)];
    await edit(s, [{ productId: s.pC.id, qty: 3, unitPrice: 5 }], "OPERATOR");
    expect([await invoiceNow(s), await billedRows(s)]).toEqual(before);
    expect(await moved(s)).toEqual([-3]);
  }, 90_000);

  it("W-2915: switched off, partly invoiced, not delivered yet: a note saves and the sent invoice is as it was", async () => {
    const s = await partlyBilled();
    await prisma.order.update({ where: { id: s.order.id }, data: { status: "CONFIRMED" } });
    await prisma.orderItem.updateMany({
      where: { orderId: s.order.id },
      data: { deliveredQty: 0, status: "PENDING" },
    });
    const before = [await invoiceNow(s), await billedRows(s)];
    await edit(s, [{ id: s.lineB.id, qty: 5 }], "OPERATOR");
    expect([await invoiceNow(s), await billedRows(s)]).toEqual(before);
  }, 90_000);

  it("W-2915: switched off, partly invoiced sale: a raise of a billed line is not saved", async () => {
    const s = await partlyBilled();
    const before = [await invoiceNow(s), await billedRows(s)];
    await expect(edit(s, [{ id: s.lineA.id, qty: 12 }], "OPERATOR")).rejects.toMatchObject({
      message: SWITCHED_OFF,
    });
    expect([await invoiceNow(s), await billedRows(s)]).toEqual(before);
  }, 90_000);

  it("W-2915: switched off: renaming a line of a sent invoice's order is a change to it", async () => {
    const s = await seed();
    await prisma.orderItem.update({
      where: { id: s.lineA.id },
      data: { productId: null, name: "Delivery fee" },
    });
    await deny(s, ["ISSUED_EDIT"]);
    await expect(
      edit(s, [{ id: s.lineA.id, name: "Other fee" }], "OPERATOR"),
    ).rejects.toMatchObject({ message: SWITCHED_OFF });
  }, 90_000);

  it.each([
    ["a new price", { unitPrice: 4.5 }],
    ["a marked quantity", { qty: 12, correctDelivered: true }],
  ])(
    "W-2915: staff: %s on a delivered line with a return in the same save saves, as before",
    async (_n, change) => {
      const s = await seed();
      const real = orders.inlineReturns;
      orders.inlineReturns = returnWriter();
      try {
        await editWith(s, {
          items: [{ id: s.lineA.id, ...change }],
          inlineReturn: {
            returnKey: `rk-${randomUUID()}`,
            items: [{ productId: s.pA.id, qty: 1, restock: true }],
          },
        });
      } finally {
        orders.inlineReturns = real;
      }
      expect(await prisma.return.count({ where: { tenantId: s.tenantId } })).toBe(1);
    },
    90_000,
  );

  it("guard: switched off: saving the order again without a change saves", async () => {
    const s = await seed();
    await deny(s, ["ISSUED_EDIT"]);
    const before = await invoiceNow(s);
    await edit(s, [{ id: s.lineA.id, qty: 10 }], "OPERATOR");
    await edit(s, [{ id: s.lineA.id, qty: 10 }], "OPERATOR");
    expect(await invoiceNow(s)).toEqual(before);
    const pending = await sentPending(["ISSUED_EDIT"]);
    await editWith(pending, {
      items: [{ id: pending.lineA.id, qty: 10 }],
      ackSentRevert: true,
    });
    expect(await invoiceNow(pending)).toEqual([50, "SENT"]);
  }, 120_000);

  /** The second line (B) is on the order but not on the sent invoice. */
  it.each([
    ["delivered", {}, "DELIVERED"],
    ["not yet delivered", { pickup: true }, "PENDING"], // an edit of a confirmed order goes back to pending
  ] as const)(
    "guard: switched off: a quantity change on a line that is not on the sent invoice saves (%s)",
    async (_n, shape, status) => {
      const s = await seed({ ...shape, on: false, withB: { d: 0 } });
      const inv = s.invoice!.id;
      await prisma.invoiceItem.deleteMany({ where: { invoiceId: inv, productId: s.pB.id } });
      await prisma.invoice.update({
        where: { id: inv },
        data: { status: "SENT", subtotal: 50, total: 50 },
      });
      const lineB = await prisma.orderItem.findFirstOrThrow({
        where: { orderId: s.order.id, productId: s.pB.id },
      });
      await prisma.orderItem.update({ where: { id: lineB.id }, data: { invoicedQty: 0 } });
      await deny(s, ["ISSUED_EDIT"]);
      await editWith(s, { items: [{ id: lineB.id, qty: 6 }], ackSentRevert: true });
      expect(Number((await lineOf(lineB.id)).qty)).toBe(6);
      expect(await invoiceNow(s)).toEqual([50, "SENT"]);
      const order = await prisma.order.findUniqueOrThrow({ where: { id: s.order.id } });
      expect(order.status).toBe(status);
    },
    90_000,
  );

  it("guard: the pending-order sweep leaves a sent invoice as it is", async () => {
    const s = await seed({ pickup: true });
    await prisma.invoice.update({ where: { id: s.invoice!.id }, data: { status: "SENT" } });
    await prisma.order.update({ where: { id: s.order.id }, data: { status: "PENDING" } });
    const other = await prisma.order.create({
      data: {
        tenantId: s.tenantId,
        customerId: s.order.customerId,
        orderNumber: `${s.order.orderNumber}-B`,
        status: "PENDING",
        fulfillPath: "PICKUP",
        subtotal: 15,
        total: 15,
      } as any,
    });
    await prisma.orderItem.create({
      data: {
        tenantId: s.tenantId,
        orderId: other.id,
        productId: s.pC.id,
        qty: 3,
        unitPrice: 5,
        subtotal: 15,
      } as any,
    });
    await deny(s, ["ISSUED_EDIT"]);
    await tenantCtx.run(s.tenantId, () =>
      orders.mergeAllPendingForCustomer(s.order.customerId, {}, { actor: s.principal("OPERATOR") }),
    );
    expect(await invoiceNow(s)).toEqual([50, "SENT"]);
  }, 90_000);

  it("W-2915: switched off: a price change on a sent invoice is not saved", async () => {
    const s = await seed();
    await deny(s, ["ISSUED_EDIT"]);
    const line = await prisma.invoiceItem.findFirstOrThrow({ where: { invoiceId: s.invoice!.id } });
    const dto = { scope: "SINGLE", items: [{ itemId: line.id, newUnitPrice: 6 }] };
    await expect(
      tenantCtx.run(s.tenantId, () =>
        invoicesService.applyPriceAdjustment(s.invoice!.id, dto, s.principal("OPERATOR")),
      ),
    ).rejects.toMatchObject({ message: SWITCHED_OFF });
    expect((await invoiceNow(s))[0]).toBe(50);
  }, 90_000);

  it("guard: kept and came back on one entry is a 400, nothing written", async () => {
    const s = await seed();
    await expect(
      edit(s, [{ id: s.lineA.id, qty: 8, billOnly: true, correctDelivered: true }]),
    ).rejects.toMatchObject({ status: 400 });
    expect(await newRows(s)).toEqual([]);
  }, 90_000);

  // --- removals and swaps --------------------------------------------------------------------------------------------

  it("shipped line removed, kept: 0 rows, on-hand 90, the line stays live at 0 with delivered 10, the invoice has no such line", async () => {
    const s = await seed({ withB: { d: 5 } });
    const items = [{ id: s.lineA.id, action: "CANCEL", billOnly: true }];
    await edit(s, items); // today: 409 "can't be removed"
    expect(await newRows(s)).toEqual([]); // wrong value after the build: +10
    expect(await onHand(s.pA.id)).toBe(90);
    const a = await lineOf(s.lineA.id);
    expect({ status: a.status, qty: Number(a.qty), d: Number(a.deliveredQty) }).toEqual({
      status: "DELIVERED",
      qty: 0,
      d: 10,
    });
    expect(await invoiceQtyOf(s, s.pA.id)).toBe(0);
    expect(
      await prisma.invoiceItem.count({ where: { invoiceId: s.invoice!.id, productId: s.pA.id } }),
    ).toBe(0);
    await expectParity(s);
    await expectReplayMovesNothing(s, items);
  }, 90_000);

  it("shipped line removed, came back: one +10 row, delivered 0", async () => {
    const s = await seed({ withB: { d: 5 } });
    const items = [{ id: s.lineA.id, action: "CANCEL", deliveredTo: 0 }];
    await edit(s, items); // today: 409
    const rows = await newRows(s);
    expect(rows.map((r) => ({ p: r.productId, q: Number(r.quantity) }))).toEqual([
      { p: s.pA.id, q: 10 },
    ]);
    expect(Number((await lineOf(s.lineA.id)).deliveredQty)).toBe(0);
    expect(await onHand(s.pA.id)).toBe(100);
    await expectParity(s);
    await expectReplayMovesNothing(s, items);
  }, 90_000);

  it("swap A to C on a shipped line, came back: one +10 A row and one -10 C row in one transaction", async () => {
    const s = await seed({ withB: { d: 5 } });
    const items = [
      { id: s.lineA.id, action: "CANCEL", deliveredTo: 0 },
      { productId: s.pC.id, qty: 10, unitPrice: 5 },
    ];
    await edit(s, items); // today: 409
    const rows = await newRows(s);
    expect(
      rows.map((r) => ({ p: r.productId, q: Number(r.quantity) })).sort((x, y) => x.q - y.q),
    ).toEqual([
      { p: s.pC.id, q: -10 },
      { p: s.pA.id, q: 10 },
    ]); // wrong value: only one of them
    expect({ a: await onHand(s.pA.id), c: await onHand(s.pC.id) }).toEqual({ a: 100, c: 30 });
    await expectParity(s);
  }, 90_000);

  it("guard: shipped 10 raised to 12 (came back mark): SALE total -12 for A", async () => {
    const s = await seed();
    const items = [{ id: s.lineA.id, qty: 12, correctDelivered: true }];
    await edit(s, items);
    expect(await onHand(s.pA.id)).toBe(88);
    expect(await invoiceQtyOf(s, s.pA.id)).toBe(12);
    await expectParity(s);
    await expectReplayMovesNothing(s, items);
  }, 90_000);

  // --- a DELIVERED line with no delivered figure (B1063 shape), beside the lock-class case (R-680 N3) -----------------

  it("delivered-0 (a): no line has a delivered figure, cut 10 to 8 is asked like a counted line: 409 LINE_ALREADY_DELIVERED, 0 rows", async () => {
    const s = await seed({ dA: 0 });
    await expect(edit(s, [{ id: s.lineA.id, qty: 8 }])).rejects.toEqual(
      conflictCode("LINE_ALREADY_DELIVERED"),
    ); // wrong value: 200 with a +2 row
    expect(await newRows(s)).toEqual([]);
    await expectParity(s);
  }, 90_000);

  it("delivered-0 (b): A delivered, B has delivered 0, cut B 5 to 3 is asked like a counted line: 409 LINE_ALREADY_DELIVERED, 0 rows", async () => {
    const s = await seed({ withB: { d: 0 } });
    await expect(edit(s, [{ id: s.lineB!.id, qty: 3 }])).rejects.toEqual(
      conflictCode("LINE_ALREADY_DELIVERED"),
    ); // wrong values: 200 with a +2 row (B1063), or 409 ORDER_CHANGED_DURING_EDIT
    expect(await newRows(s)).toEqual([]);
    await expectParity(s);
  }, 90_000);

  // --- W-2537 gate 5: a PICKUP order handed over by the real pickup-complete, then edited from the invoice side ----------

  /** The real hand-over of a store-pickup order: `PickupCompleteService` over the harness's real OrdersService (no payment: on account). */
  const pickupComplete = (s: Seeded) =>
    tenantCtx.run(s.tenantId, () =>
      new PickupCompleteService(
        orders,
        invoicesService,
        prisma,
        { get: async () => ({ methods: ["ROUTE", "SHIP", "PICKUP"], counter: "off" }) } as never,
        { emitRouteProgress: jest.fn() } as never,
      ).complete(s.order.id, {} as never, s.principal("TENANT_ADMIN"), `key-${s.order.id}`),
    );

  it("PICKUP order through pickup-complete: a cut asks kept or came back; a legacy deliveredQty-0 line is asked the same way", async () => {
    // Stamped hand-over (after 2026-10-09): delivered 10 from the hand-over itself, no stock row of its own.
    const s = await seed({ pickup: true });
    await pickupComplete(s);
    expect((await prisma.order.findUniqueOrThrow({ where: { id: s.order.id } })).status).toBe(
      "DELIVERED",
    );
    expect((await prisma.invoice.findUniqueOrThrow({ where: { id: s.invoice!.id } })).status).toBe(
      "SENT",
    ); // the hand-over sends the draft
    expect(Number((await lineOf(s.lineA.id)).deliveredQty)).toBe(10); // wrong value: 0 (B1063)
    expect(await newRows(s)).toEqual([]); // the hand-over moves no stock; the create's -10 stays
    expect(await onHand(s.pA.id)).toBe(90);
    // neither mark: the engine asks which one (the old-client guard), nothing written
    await expect(edit(s, [{ id: s.lineA.id, qty: 8 }])).rejects.toEqual(
      conflictCode("LINE_ALREADY_DELIVERED"),
    ); // wrong value: 200 with a +2 row restocking pieces that left the shop
    expect(await newRows(s)).toEqual([]);
    // kept: billed down, goods stay out
    const kept = [{ id: s.lineA.id, qty: 8, billOnly: true }];
    await edit(s, kept);
    expect(await newRows(s)).toEqual([]);
    expect(await onHand(s.pA.id)).toBe(90);
    expect(await invoiceQtyOf(s, s.pA.id)).toBe(8);
    await expectParity(s);
    await expectReplayMovesNothing(s, kept); // the same edit twice moves stock once (here: not at all)
    // came back (8 to 6): one +2 row, then raised back to 10 with the came-back mark: the pickup-only path (a stamped delivered figure, no
    // DeliveryMutation row), so the stamp runs after the edit; the two rows net to zero
    const back = [{ id: s.lineA.id, qty: 6, correctDelivered: true }];
    await edit(s, back);
    expect((await newRows(s)).map((r) => Number(r.quantity))).toEqual([2]);
    expect(await onHand(s.pA.id)).toBe(92);
    expect(await invoiceQtyOf(s, s.pA.id)).toBe(6);
    await expectParity(s);
    await expectReplayMovesNothing(s, back);
    // an unmarked raise of a delivered line is refused like an unmarked cut, nothing written
    await expect(edit(s, [{ id: s.lineA.id, qty: 10 }])).rejects.toEqual(
      conflictCode("LINE_ALREADY_DELIVERED"),
    );
    expect((await newRows(s)).length).toBe(1);
    const raise = [{ id: s.lineA.id, qty: 10, correctDelivered: true }];
    await edit(s, raise);
    expect((await newRows(s)).map((r) => Number(r.quantity))).toEqual([2, -2]);
    expect(await onHand(s.pA.id)).toBe(90);
    expect(Number((await lineOf(s.lineA.id)).deliveredQty)).toBe(10);
    expect(await invoiceQtyOf(s, s.pA.id)).toBe(10);
    await expectParity(s);
    await expectReplayMovesNothing(s, raise);

    // Legacy hand-over (before 2026-10-09): the same order with its delivered figure never stamped.
    const old = await seed({ pickup: true });
    await pickupComplete(old);
    await prisma.orderItem.update({ where: { id: old.lineA.id }, data: { deliveredQty: 0 } });
    await expect(edit(old, [{ id: old.lineA.id, qty: 8 }])).rejects.toEqual(
      conflictCode("LINE_ALREADY_DELIVERED"),
    ); // wrong value: 200 with a +2 row (the line reads as never delivered)
    expect(await newRows(old)).toEqual([]);
    // a price-only edit passes and moves nothing
    await edit(old, [{ id: old.lineA.id, unitPrice: 6 }]);
    expect(await newRows(old)).toEqual([]);
    expect(await onHand(old.pA.id)).toBe(90);
    await expectParity(old);
  }, 180_000);

  it("W-2537 R-4081: a pickup line's FIRST edit is a came-back cut 10 to 8: delivered follows to 8, a marked raise back moves -2", async () => {
    const s = await seed({ pickup: true });
    await pickupComplete(s);
    const back = [{ id: s.lineA.id, qty: 8, correctDelivered: true }];
    await edit(s, back);
    expect((await newRows(s)).map((r) => Number(r.quantity))).toEqual([2]);
    expect(await onHand(s.pA.id)).toBe(92);
    expect(Number((await lineOf(s.lineA.id)).deliveredQty)).toBe(8); // wrong value: 10 (the stamp re-raised it)
    expect(await invoiceQtyOf(s, s.pA.id)).toBe(8);
    await expectParity(s);
    await expectReplayMovesNothing(s, back);
    await edit(s, [{ id: s.lineA.id, qty: 10, correctDelivered: true }]);
    expect((await newRows(s)).map((r) => Number(r.quantity))).toEqual([2, -2]); // wrong value: [2] (0 moved)
    expect(await onHand(s.pA.id)).toBe(90);
    expect(Number((await lineOf(s.lineA.id)).deliveredQty)).toBe(10);
    await expectParity(s);
  }, 120_000);

  it("W-2537 R-4081 siblings: a counter sale or a manual DELIVERED (stamped 10, no evidence row) cut 10 to 8 first: delivered 8, a marked raise back moves -2", async () => {
    // Same stored shape as the pickup hand-over above (qty 10, delivered 10, no DeliveryMutation row), reached by createSale's
    // or changeStatus' entry stamp instead of pickup-complete; the edit path past the stamp is the same one.
    const s = await seed({ counted: 0 });
    expect(await prisma.deliveryMutation.count({ where: { orderId: s.order.id } })).toBe(0);
    await edit(s, [{ id: s.lineA.id, qty: 8, correctDelivered: true }]);
    expect((await newRows(s)).map((r) => Number(r.quantity))).toEqual([2]);
    expect(Number((await lineOf(s.lineA.id)).deliveredQty)).toBe(8); // wrong value: 10
    await edit(s, [{ id: s.lineA.id, qty: 10, correctDelivered: true }]);
    expect((await newRows(s)).map((r) => Number(r.quantity))).toEqual([2, -2]);
    expect(await onHand(s.pA.id)).toBe(90);
    await expectParity(s);
  }, 120_000);

  // W-2537 seat A: more corrected lines with no evidence row (stamped delivered figure only). The stamp must leave each one
  // as the correction restated it, and must still stamp a line the same edit added.
  const deliveredAndQty = async (id: string) => {
    const l = await lineOf(id);
    return { qty: Number(l.qty), d: Number(l.deliveredQty) };
  };
  const rowsBy = async (s: Seeded) =>
    (await newRows(s)).map((r) => ({ p: r.productId, q: Number(r.quantity) }));

  it("W-2537 box line, no evidence row: 2 boxes of 12 split to 1 box + 6 pieces (came back): +6, delivered 18; raised back to 2 boxes: -6", async () => {
    const s = await seed({ qA: 24, dA: 24, counted: 0 });
    // This test's own records, re-shaped from 24 loose pieces into 2 boxes of 12 at 5.00 a box.
    const box = { boxes: 2, pieces: 0, unitsPerBox: 12, subtotal: 10 };
    await prisma.product.update({ where: { id: s.pA.id }, data: { unitsPerBox: 12 } });
    await prisma.orderItem.update({ where: { id: s.lineA.id }, data: box });
    await prisma.invoiceItem.updateMany({ where: { invoiceId: s.invoice!.id }, data: box });
    const money = { subtotal: 10, total: 10 };
    await prisma.order.update({ where: { id: s.order.id }, data: money });
    await prisma.invoice.update({ where: { id: s.invoice!.id }, data: money });
    const split = [{ id: s.lineA.id, boxes: 1, pieces: 6, correctDelivered: true }];
    await edit(s, split);
    expect(await rowsBy(s)).toEqual([{ p: s.pA.id, q: 6 }]);
    expect(await deliveredAndQty(s.lineA.id)).toEqual({ qty: 18, d: 18 }); // wrong value: d 24
    expect(await onHand(s.pA.id)).toBe(82);
    expect(await invoiceQtyOf(s, s.pA.id)).toBe(18);
    const billed = await prisma.invoice.findUniqueOrThrow({ where: { id: s.invoice!.id } });
    expect(Number((await lineOf(s.lineA.id)).subtotal)).toBe(7.5); // 1.5 boxes at 5.00
    expect(Number(billed.total)).toBe(7.5);
    await expectParity(s);
    await expectReplayMovesNothing(s, split);
    await edit(s, [{ id: s.lineA.id, boxes: 2, pieces: 0, correctDelivered: true }]);
    expect((await rowsBy(s)).map((r) => r.q)).toEqual([6, -6]); // wrong value: [6]
    expect(await deliveredAndQty(s.lineA.id)).toEqual({ qty: 24, d: 24 });
    expect(await onHand(s.pA.id)).toBe(76);
    await expectParity(s);
  }, 120_000);

  it("W-2537 unit line, no evidence row: 3 cases of 24 cut to 2 (came back): +24, delivered 48; raised back to 3: -24", async () => {
    const s = await seed({ qA: 72, dA: 72, counted: 0 });
    // This test's own records, re-shaped from 72 loose pieces into 3 Cases of 24 at 24.00 a Case.
    await prisma.productUnit.create({
      data: {
        tenantId: s.tenantId,
        productId: s.pA.id,
        label: "Case",
        factorToBase: 24,
        price: "24.00",
      },
    });
    const cases = { unitLabel: "Case", boxes: 3, pieces: 0, unitsPerBox: 24 };
    const priced = { ...cases, unitPrice: 24, subtotal: 72 };
    await prisma.orderItem.update({ where: { id: s.lineA.id }, data: priced });
    await prisma.invoiceItem.updateMany({ where: { invoiceId: s.invoice!.id }, data: priced });
    const money = { subtotal: 72, total: 72 };
    await prisma.order.update({ where: { id: s.order.id }, data: money });
    await prisma.invoice.update({ where: { id: s.invoice!.id }, data: money });
    const lineNow = async () => {
      const l = await lineOf(s.lineA.id);
      return { unit: l.unitLabel, boxes: l.boxes, qty: Number(l.qty), d: Number(l.deliveredQty) };
    };
    const cut = [{ id: s.lineA.id, unitLabel: "Case", qty: 2, correctDelivered: true }];
    await edit(s, cut);
    expect(await rowsBy(s)).toEqual([{ p: s.pA.id, q: 24 }]);
    expect(await lineNow()).toEqual({ unit: "Case", boxes: 2, qty: 48, d: 48 }); // wrong value: d 72
    expect(await onHand(s.pA.id)).toBe(52);
    expect(await invoiceQtyOf(s, s.pA.id)).toBe(48);
    await expectParity(s);
    await expectReplayMovesNothing(s, cut);
    await edit(s, [{ id: s.lineA.id, unitLabel: "Case", qty: 3, correctDelivered: true }]);
    expect((await rowsBy(s)).map((r) => r.q)).toEqual([24, -24]); // wrong value: [24]
    expect(await lineNow()).toEqual({ unit: "Case", boxes: 3, qty: 72, d: 72 });
    expect(await onHand(s.pA.id)).toBe(28);
    await expectParity(s);
  }, 120_000);

  it("W-2537 one save, no evidence rows: A corrected 10 to 8, B raised 5 to 7, C added 3: rows +2, -2, -3; delivered 8, 7, 3", async () => {
    const s = await seed({ counted: 0, withB: { d: 5 } });
    await prisma.deliveryMutation.deleteMany({ where: { orderId: s.order.id } }); // this order's only row is B's
    await edit(s, [
      { id: s.lineA.id, qty: 8, correctDelivered: true },
      { id: s.lineB.id, qty: 7, correctDelivered: true },
      { productId: s.pC.id, qty: 3 },
    ]);
    const rows = await rowsBy(s);
    expect(rows).toHaveLength(3);
    expect(rows).toEqual(
      expect.arrayContaining([
        { p: s.pA.id, q: 2 },
        { p: s.pB.id, q: -2 },
        { p: s.pC.id, q: -3 },
      ]),
    );
    const added = await prisma.orderItem.findFirstOrThrow({
      where: { orderId: s.order.id, productId: s.pC.id },
    });
    expect(await deliveredAndQty(s.lineA.id)).toEqual({ qty: 8, d: 8 }); // wrong value: d 10
    expect(await deliveredAndQty(s.lineB.id)).toEqual({ qty: 7, d: 7 });
    expect(await deliveredAndQty(added.id)).toEqual({ qty: 3, d: 3 }); // the added line is still stamped
    expect(await onHand(s.pA.id)).toBe(92);
    expect(await onHand(s.pB.id)).toBe(43);
    expect(await onHand(s.pC.id)).toBe(37);
    await expectParity(s);
  }, 120_000);

  // --- R-681: the lock class follows the decider -----------------------------------------------------------------------

  it("R-681: an unrelated line add on an invoice-led DELIVERED order that holds a delivered line (admin): 200, one SALE -3 row", async () => {
    const s = await seed();
    const items = [{ productId: s.pC.id, qty: 3, unitPrice: 5 }];
    await edit(s, items); // after PR 1: 409 ORDER_CHANGED_DURING_EDIT
    const rows = await newRows(s);
    expect(rows.map((r) => ({ p: r.productId, type: r.type, q: Number(r.quantity) }))).toEqual([
      { p: s.pC.id, type: "SALE", q: -3 },
    ]);
    await expectParity(s);
  }, 90_000);

  // --- money guard ------------------------------------------------------------------------------------------------------

  it("W-1900 (was the guard: a kept cut below the amount paid, 409): a cash payment is lowered and the excess kept as credit, 0 stock rows", async () => {
    const s = await seed({ paid: 50 });
    await edit(s, [{ id: s.lineA.id, qty: 8, billOnly: true }]); // wrong value before W-1900: 409 ORDER_EDIT_WOULD_OVERPAY
    expect(await newRows(s)).toEqual([]);
    const inv = await prisma.invoice.findUniqueOrThrow({ where: { id: s.invoice!.id } });
    expect([Number(inv.total), inv.status]).toEqual([40, "PAID"]);
    const rows = await prisma.invoicePayment.findMany({ where: { invoiceId: s.invoice!.id } });
    expect(rows.map((r) => Number(r.amount))).toEqual([40]);
    const adv = await prisma.advancePayment.findMany({ where: { sourcePaymentId: rows[0].id } });
    expect(adv.map((a) => Number(a.amount))).toEqual([10]);
    await expectParity(s);
  }, 90_000);

  it("W-2915: Orders only staff cut a paid sale 50 to 40, the same result as an admin", async () => {
    const s = await seed({ paid: 50 });
    await deny(s, ["FINANCE"]);
    await edit(s, [{ id: s.lineA.id, qty: 8, billOnly: true }], "OPERATOR");
    const inv = await prisma.invoice.findUniqueOrThrow({ where: { id: s.invoice!.id } });
    expect([Number(inv.total), inv.status]).toEqual([40, "PAID"]);
    await expectParity(s);
  }, 90_000);

  it("W-2915: switched off, cutting a paid sale asks for an admin, not for a credit memo", async () => {
    const s = await seed({ paid: 50 });
    await deny(s, ["ISSUED_EDIT"]);
    const before = await sentNow(s);
    await expect(
      edit(s, [{ id: s.lineA.id, qty: 8, billOnly: true }], "OPERATOR"),
    ).rejects.toMatchObject({ message: "You can't change sent invoices. Ask an admin for help." });
    expect(await sentNow(s)).toEqual(before);
  }, 90_000);

  it("guard: an unmarked quantity raise by staff still saves, twice, as it did before", async () => {
    const s = await seed();
    const items = [{ id: s.lineA.id, qty: 12 }];
    await edit(s, items, "OPERATOR");
    await edit(s, items, "OPERATOR");
    expect(Number((await lineOf(s.lineA.id)).qty)).toBe(12);
    await expectParity(s);
  }, 90_000);

  // --- W-2172 (R-3401 SHOULD 2): a stamped-line answer on an invoice-led DELIVERED sale moves no money -------------------------

  it("W-2172: customer has them, never left and its undo on an invoice-led DELIVERED sale: invoice, lines, payment and credit rows byte-identical", async () => {
    const s = await seed({ dA: 12, qA: 10, counted: 0, paid: 50 });
    const money = async () => ({
      invoices: await prisma.invoice.findMany({
        where: { orderId: s.order.id },
        orderBy: { id: "asc" },
      }),
      items: await prisma.invoiceItem.findMany({
        where: { invoice: { orderId: s.order.id } },
        orderBy: { id: "asc" },
      }),
      payments: await prisma.invoicePayment.findMany({
        where: { invoice: { orderId: s.order.id } },
        orderBy: { id: "asc" },
      }),
      creditNotes: await prisma.creditNote.findMany({
        where: { customerId: s.order.customerId },
        orderBy: { id: "asc" },
      }),
      advances: await prisma.advancePayment.findMany({
        where: { customerId: s.order.customerId },
        orderBy: { id: "asc" },
      }),
    });
    const before = await money();
    const why = { deliveredReason: "Counter pickup, checked with the customer" };
    await edit(s, [{ id: s.lineA.id, customerHas: true, ...why }]);
    expect(await money()).toEqual(before);
    await edit(s, [{ id: s.lineA.id, customerHas: false, ...why }]);
    expect(await money()).toEqual(before);
    await edit(s, [{ id: s.lineA.id, deliveredTo: 10, ...why }]);
    expect(Number((await lineOf(s.lineA.id)).deliveredQty)).toBe(10);
    expect(await money()).toEqual(before);
    await edit(s, [{ id: s.lineA.id, deliveredTo: 12, ...why }]);
    expect(Number((await lineOf(s.lineA.id)).deliveredQty)).toBe(12);
    expect(await money()).toEqual(before);
  }, 90_000);

  // --- switch off: master's answer --------------------------------------------------------------------------------------

  it("switch off: kept, came back, kept removal and came-back removal each get master's 409, 0 rows", async () => {
    const s = await seed({ on: false, withB: { d: 5 } });
    for (const items of [
      [{ id: s.lineA.id, qty: 8, billOnly: true }],
      [{ id: s.lineA.id, qty: 8, correctDelivered: true }],
      [{ id: s.lineA.id, action: "CANCEL", billOnly: true }],
      [{ id: s.lineA.id, action: "CANCEL", deliveredTo: 0 }],
    ]) {
      // eslint-disable-next-line no-await-in-loop
      await expect(edit(s, items)).rejects.toEqual(conflictCode("LINE_ALREADY_DELIVERED"));
    }
    expect(await newRows(s)).toEqual([]);
    await expectParity(s);
  }, 90_000);

  it("switch off: an unrelated line add on a DELIVERED order still books its own SALE row only (master)", async () => {
    const s = await seed({ on: false });
    await edit(s, [{ productId: s.pC.id, qty: 3, unitPrice: 5 }]);
    expect((await newRows(s)).map((r) => ({ p: r.productId, q: Number(r.quantity) }))).toEqual([
      { p: s.pC.id, q: -3 },
    ]);
    await expectParity(s);
  }, 90_000);

  // --- amendment (followups.md:38): the return cap and the never-billed gap read deliveredQty ---------------------------

  /** A truck (DRIVER-created) STANDARD return of `qty` x A, approved and received with restock. */
  async function truckReturn(s: Seeded, qty: number) {
    const created: any = await tenantCtx.run(s.tenantId, () =>
      returnsService.create(
        { orderId: s.order.id, reason: "EXCESS_ORDER", items: [{ productId: s.pA.id, qty }] },
        s.users.DRIVER,
        "DRIVER",
      ),
    );
    await tenantCtx.run(s.tenantId, () => returnsService.approve(created.id));
    await tenantCtx.run(s.tenantId, () =>
      returnsService.receive(created.id, s.users.OPERATOR, { restock: true }),
    );
    const item: any = await prisma.returnItem.findFirstOrThrow({ where: { returnId: created.id } });
    const estimate = Number(
      ((await tenantCtx.run(s.tenantId, () => returnsService.findOne(created.id))) as any)
        .refundEstimate ?? 0,
    );
    return { neverBilled: Number(item.neverBilledQty ?? 0), estimate };
  }
  const returnedOf = async (s: Seeded) =>
    (
      await prisma.stockMovement.findMany({
        where: { tenantId: s.tenantId, productId: s.pA.id, type: MovementType.RETURN },
      })
    ).reduce((sum, r) => sum + Number(r.quantity), 0);

  it("amendment: a shipped line billed down 10 to 0 (kept), then a truck return of 10: taken, stock +10, all never-billed, refund 0", async () => {
    const s = await seed({ withB: { d: 5 } });
    await edit(s, [{ id: s.lineA.id, action: "CANCEL", billOnly: true }]);
    const r = await truckReturn(s, 10); // wrong value: 409 / 400 (the cap reads the billed qty 0)
    expect(await returnedOf(s)).toBe(10);
    expect(await onHand(s.pA.id)).toBe(100);
    expect(r).toEqual({ neverBilled: 10, estimate: 0 }); // wrong value: refund 10 pieces (50.00)
  }, 90_000);

  it("REG-B1590: after kept 8 then came back 6, a truck return of 2 is all never-billed and refunds 0.00", async () => {
    const s = await seed();
    await edit(s, [{ id: s.lineA.id, qty: 8, billOnly: true }]);
    await edit(s, [{ id: s.lineA.id, qty: 6, correctDelivered: true }]);
    const r = await truckReturn(s, 2);
    expect(await returnedOf(s)).toBe(2);
    expect(await onHand(s.pA.id)).toBe(94); // 92 after the came-back cut, +2 returned
    expect(r).toEqual({ neverBilled: 2, estimate: 0 }); // wrong value: neverBilled 0
  }, 90_000);

  it("amendment mirror: billed 10, truck return of 10: nothing never-billed, refund 10 pieces (50.00)", async () => {
    const s = await seed({ withB: { d: 5 } });
    const r = await truckReturn(s, 10);
    expect(await returnedOf(s)).toBe(10);
    expect(r).toEqual({ neverBilled: 0, estimate: 50 });
  }, 90_000);

  // --- Amendment 1 pins (R-731): the switch-off over-delivered line, partial delivery, the void step -------------------

  /** An office (OPERATOR-created) STANDARD return of `qty` x A, approved and received with restock: billed first. */
  async function officeReturn(s: Seeded, qty: number) {
    const created: any = await tenantCtx.run(s.tenantId, () =>
      returnsService.create(
        { orderId: s.order.id, reason: "EXCESS_ORDER", items: [{ productId: s.pA.id, qty }] },
        s.users.OPERATOR,
        "OPERATOR",
      ),
    );
    await tenantCtx.run(s.tenantId, () => returnsService.approve(created.id));
    await tenantCtx.run(s.tenantId, () =>
      returnsService.receive(created.id, s.users.OPERATOR, { restock: true }),
    );
    const item: any = await prisma.returnItem.findFirstOrThrow({ where: { returnId: created.id } });
    const estimate = Number(
      ((await tenantCtx.run(s.tenantId, () => returnsService.findOne(created.id))) as any)
        .refundEstimate ?? 0,
    );
    return { neverBilled: Number(item.neverBilledQty ?? 0), estimate };
  }

  it("Amendment 1, switch off, order-led {qty 2, delivered 4}: a truck return of 3 is taken (stock +3), never-billed first: 2 never billed, refund 1 piece (5.00)", async () => {
    const s = await seed({ on: false, qA: 2, dA: 4 });
    const r = await truckReturn(s, 3); // master: 400 (the cap read qty 2)
    expect(await returnedOf(s)).toBe(3);
    expect(r).toEqual({ neverBilled: 2, estimate: 5 });
  }, 90_000);

  it("Amendment 1, switch off, order-led {qty 2, delivered 4}: an office return of 3 is taken (stock +3), counted extras first (O1e): 2 never billed, refund never above the 2 billed pieces (10.00)", async () => {
    const s = await seed({ on: false, qA: 2, dA: 4 });
    const r = await officeReturn(s, 3); // master: 400 (the cap read qty 2)
    expect(await returnedOf(s)).toBe(3);
    // W-2146 O1e (decision.md line 5): the office row counted 4 against qty 2, so the 2 extras come back first at 0.00, then 1 billed
    expect(r).toEqual({ neverBilled: 2, estimate: 5 }); // wrong value: 15.00 (a refund for a piece nobody paid for)
  }, 90_000);

  it("Amendment 1, switch off, order-led {qty 2, delivered 4}: a return of 5 is a 400, no RETURN row", async () => {
    const s = await seed({ on: false, qA: 2, dA: 4 });
    await expect(truckReturn(s, 5)).rejects.toMatchObject({ status: 400 });
    expect(await returnedOf(s)).toBe(0);
  }, 90_000);

  // --- Amendment 2 (decision record, 12-02): the never-invoiced refund pool. Prior = the order's STANDARD returns with refund
  // evidence (REFUNDED, or a credit note link, or refundedAt), replayed in refund order through one engine; exhaustion is a 400
  // RETURN_ALREADY_REFUNDED and the return stays RECEIVED. Cases are numbered as in the record.

  /** A STANDARD return of `qty` x A created by `role` (PENDING); its id. `orderItemId` names the line (absent = pooled). */
  async function createdReturn(
    s: Seeded,
    qty: number,
    role: "OPERATOR" | "DRIVER",
    orderItemId?: string,
  ) {
    const created: any = await tenantCtx.run(s.tenantId, () =>
      returnsService.create(
        {
          orderId: s.order.id,
          reason: "EXCESS_ORDER",
          items: [{ productId: s.pA.id, qty, ...(orderItemId ? { orderItemId } : {}) }],
        },
        s.users[role],
        role,
      ),
    );
    return created.id as string;
  }
  /** Approves and receives (restock) a created return. */
  async function receiveIt(s: Seeded, returnId: string) {
    await tenantCtx.run(s.tenantId, () => returnsService.approve(returnId));
    await tenantCtx.run(s.tenantId, () =>
      returnsService.receive(returnId, s.users.OPERATOR, { restock: true }),
    );
    return returnId;
  }
  const receivedReturn = async (
    s: Seeded,
    qty: number,
    role: "OPERATOR" | "DRIVER",
    orderItemId?: string,
  ) => receiveIt(s, await createdReturn(s, qty, role, orderItemId));
  /** Refunds a received return as store credit; the claimed Return.refundAmount. */
  async function refundOf(s: Seeded, returnId: string, dto: any = { method: "CREDIT_NOTE" }) {
    await tenantCtx.run(s.tenantId, () =>
      returnsService.processRefund(returnId, dto, s.principal("TENANT_ADMIN")),
    );
    const row: any = await prisma.return.findUniqueOrThrow({ where: { id: returnId } });
    return Number(row.refundAmount ?? 0);
  }
  /** Rule 6: the refund is refused 400 RETURN_ALREADY_REFUNDED and the return stays RECEIVED, with no claim and no note. */
  async function expectRefused(s: Seeded, returnId: string) {
    const err: any = await tenantCtx
      .run(s.tenantId, () =>
        returnsService.processRefund(
          returnId,
          { method: "CREDIT_NOTE" } as any,
          s.principal("TENANT_ADMIN"),
        ),
      )
      .then(() => undefined)
      .catch((e) => e);
    expect(err?.getStatus?.()).toBe(400);
    expect(err.getResponse()).toMatchObject({ code: "RETURN_ALREADY_REFUNDED" });
    expect(String(err.getResponse().message)).not.toMatch(/cancel/i);
    const row: any = await prisma.return.findUniqueOrThrow({ where: { id: returnId } });
    expect({
      status: row.status,
      creditNoteId: row.creditNoteId,
      refundAmount: row.refundAmount,
    }).toEqual({
      status: "RECEIVED",
      creditNoteId: null,
      refundAmount: null,
    });
  }
  const estimateOf = async (s: Seeded, returnId: string) => {
    const r: any = await tenantCtx.run(s.tenantId, () => returnsService.findOne(returnId));
    return { estimate: Number(r.refundEstimate ?? 0), reason: r.refundEstimateReason ?? null };
  };
  // the column says dA (so the create cap admits a second return) but the office counted only qty 2: no extras, billed first
  const neverInvoiced = (dA = 4) => seed({ on: false, qA: 2, dA, noInvoice: true, counted: 2 });

  it("case 3: never invoiced A {q2, d4, counted 2} at 5.00: office 2 refunded 10.00, then office 2 is refused RETURN_ALREADY_REFUNDED (wrong value: 10.00, 20.00 in all)", async () => {
    const s = await neverInvoiced();
    expect(await refundOf(s, await receivedReturn(s, 2, "OPERATOR"))).toBe(10);
    const second = await receivedReturn(s, 2, "OPERATOR");
    expect(await estimateOf(s, second)).toEqual({ estimate: 0, reason: "ALREADY_REFUNDED" });
    await expectRefused(s, second);
    expect(await returnedOf(s)).toBe(4);
  }, 90_000);

  it("W-2146 O1e: never invoiced A {q2, d4} with office evidence of 4: an office return of 2 takes the 2 extras at 0.00, the next 2 refunds 10.00", async () => {
    const s = await seed({ on: false, qA: 2, dA: 4, noInvoice: true });
    expect(await refundOf(s, await receivedReturn(s, 2, "OPERATOR"))).toBe(0);
    expect(await refundOf(s, await receivedReturn(s, 2, "OPERATOR"))).toBe(10);
  }, 90_000);

  it("R-738 kept: a truck return of 2 (never billed, 0.00), then an office return of 2: 10.00", async () => {
    const s = await neverInvoiced();
    expect(await refundOf(s, await receivedReturn(s, 2, "DRIVER"))).toBe(0);
    expect(await refundOf(s, await receivedReturn(s, 2, "OPERATOR"))).toBe(10);
  }, 90_000);

  it("case 4: office 1 then 3: 5.00, 5.00; in reverse refund order (3 first): 10.00, then 1 is refused", async () => {
    const s = await neverInvoiced();
    expect(await refundOf(s, await receivedReturn(s, 1, "OPERATOR"))).toBe(5);
    expect(await refundOf(s, await receivedReturn(s, 3, "OPERATOR"))).toBe(5); // wrong value: 10.00 (15.00 in all)
    const t = await neverInvoiced();
    const one = await receivedReturn(t, 1, "OPERATOR");
    const three = await receivedReturn(t, 3, "OPERATOR");
    expect(await refundOf(t, three)).toBe(10);
    await expectRefused(t, one);
  }, 90_000);

  it("case 15 (supersedes the created-before pin): two office returns of 2 received, the LATER one refunded first: 10.00, then the earlier one is refused", async () => {
    const s = await neverInvoiced();
    const first = await receivedReturn(s, 2, "OPERATOR");
    const second = await receivedReturn(s, 2, "OPERATOR");
    expect(await refundOf(s, second)).toBe(10); // wrong value (created-before, eb1e1f37c1): 0.00
    await expectRefused(s, first);
  }, 90_000);

  it("case 5: an earlier PENDING return reserves nothing: R2 refunded 10.00 (wrong value: 0.00), then R1 received is refused", async () => {
    const s = await neverInvoiced();
    const r1 = await createdReturn(s, 2, "OPERATOR");
    expect(await refundOf(s, await receivedReturn(s, 2, "OPERATOR"))).toBe(10);
    await receiveIt(s, r1);
    await expectRefused(s, r1);
  }, 90_000);

  it("case 6: a truck return created first and not received reserves nothing: office 2 refunded 10.00; once received (2 never billed) it closes at 0.00", async () => {
    const s = await neverInvoiced();
    const truck = await createdReturn(s, 2, "DRIVER");
    expect(await refundOf(s, await receivedReturn(s, 2, "OPERATOR"))).toBe(10); // wrong value: 0.00
    await receiveIt(s, truck);
    expect(
      Number(
        (await prisma.returnItem.findFirstOrThrow({ where: { returnId: truck } })).neverBilledQty,
      ),
    ).toBe(2);
    expect(await refundOf(s, truck)).toBe(0);
    expect((await prisma.return.findUniqueOrThrow({ where: { id: truck } })).status).toBe(
      "REFUNDED",
    );
  }, 90_000);

  it("case 12 (RT4): a legacy PROCESSED return with a credit note link counts: a new return of 2 on A {q2, d4, counted 2} is refused (wrong value by status only: 10.00)", async () => {
    const s = await neverInvoiced(); // d4: the create cap must admit the second return; 2 billed at 5.00 = 10.00
    const legacy = await receivedReturn(s, 2, "OPERATOR");
    await prisma.return.update({
      where: { id: legacy },
      data: { status: "PROCESSED", creditNoteId: randomUUID(), refundAmount: 10 },
    });
    await expectRefused(s, await receivedReturn(s, 2, "OPERATOR"));
  }, 90_000);

  it("case 13: REJECTED, CANCELLED, PENDING, RECEIVED and a PROCESSED row with no evidence hold nothing: a return of 2 refunds 10.00", async () => {
    const s = await neverInvoiced(10);
    const rejected = await createdReturn(s, 2, "OPERATOR");
    await tenantCtx.run(s.tenantId, () => returnsService.reject(rejected));
    const cancelled = await createdReturn(s, 2, "OPERATOR");
    await tenantCtx.run(s.tenantId, () =>
      returnsService.cancel(cancelled, s.principal("TENANT_ADMIN")),
    );
    await createdReturn(s, 2, "OPERATOR"); // PENDING
    await receivedReturn(s, 2, "OPERATOR"); // RECEIVED
    const processed = await receivedReturn(s, 2, "OPERATOR");
    await prisma.return.update({ where: { id: processed }, data: { status: "PROCESSED" } });
    expect(await refundOf(s, await receivedReturn(s, 2, "OPERATOR"))).toBe(10);
  }, 90_000);

  it("case 13: a REFUNDED return with a null refundedAt counts; an EXTERNAL_REFUND counts", async () => {
    const s = await neverInvoiced();
    const r1 = await receivedReturn(s, 2, "OPERATOR");
    expect(await refundOf(s, r1)).toBe(10);
    await prisma.return.update({ where: { id: r1 }, data: { refundedAt: null } });
    await expectRefused(s, await receivedReturn(s, 2, "OPERATOR"));
    // An EXTERNAL_REFUND row: a recorded refund of a never-invoiced order is refused today by the paid-in-full gate (SA-740r2),
    // so the row is a legacy one, written as the claim writes it (REFUNDED, refundedAt, no credit note link)
    const t = await neverInvoiced();
    const e1 = await receivedReturn(t, 2, "OPERATOR");
    await prisma.return.update({
      where: { id: e1 },
      data: {
        status: "REFUNDED",
        refundMethod: "EXTERNAL_REFUND",
        refundedAt: new Date(),
        refundAmount: 10,
      },
    });
    await expectRefused(t, await receivedReturn(t, 2, "OPERATOR"));
  }, 90_000);

  // --- R-812 MAJOR (mac-4, executed probe): cases 1 and 2. Never invoiced, A on two lines: line 1 {qty 2, delivered 4} at 5.00
  // (10.00), line 2 {qty 2, delivered 2} at 7.00 (14.00).
  const twoLines = () =>
    seed({ on: false, qA: 2, dA: 4, noInvoice: true, secondLineA: { q: 2, d: 2, price: 7 } });

  it("case 1 (R-812): a line-1 return of 4 (10.00), then a line-2 return of 2: 14.00; each detail counts only what was refunded before it", async () => {
    const s = await twoLines();
    const first = await receivedReturn(s, 4, "OPERATOR", s.lineA.id);
    expect(await refundOf(s, first)).toBe(10);
    const second = await receivedReturn(s, 2, "OPERATOR", s.lineB!.id);
    // wrong value (eb1e1f37c1): 0.00, closed REFUNDED with no credit note (the pool lost the 4, not the 2 line 1 billed)
    expect(await refundOf(s, second)).toBe(14);
    expect((await estimateOf(s, first)).estimate).toBe(10);
    expect((await estimateOf(s, second)).estimate).toBe(14);
  }, 90_000);

  it("case 2: the other order: a line-2 return of 2 (14.00), then a line-1 return of 4: 10.00", async () => {
    const s = await twoLines();
    expect(await refundOf(s, await receivedReturn(s, 2, "OPERATOR", s.lineB!.id))).toBe(14);
    expect(await refundOf(s, await receivedReturn(s, 4, "OPERATOR", s.lineA.id))).toBe(10);
  }, 90_000);

  it("R-731 minor 1: PARTIALLY_DELIVERED 10 / delivered 6, kept cut to 8: one +2 row, delivered stays 6, replay moves nothing", async () => {
    const s = await seed({ partial: true, dA: 6 });
    const items = [{ id: s.lineA.id, qty: 8, billOnly: true }];
    await edit(s, items);
    expect(
      (await newRows(s)).map((r) => ({ p: r.productId, type: r.type, q: Number(r.quantity) })),
    ).toEqual([{ p: s.pA.id, type: "SALE", q: 2 }]); // booked 10 -> 8: only the 2 that never left come back
    const a = await lineOf(s.lineA.id);
    expect({ qty: Number(a.qty), d: Number(a.deliveredQty) }).toEqual({ qty: 8, d: 6 });
    expect(await onHand(s.pA.id)).toBe(92);
    expect(await invoiceQtyOf(s, s.pA.id)).toBe(8);
    await expectParity(s);
    await expectReplayMovesNothing(s, items);
  }, 90_000);

  it("R-731 minor 2: kept take-off of the only billed line goes to the void step: 409 ORDER_EDIT_EMPTIES_INVOICE, 0 rows", async () => {
    const s = await seed();
    await expect(edit(s, [{ id: s.lineA.id, action: "CANCEL", billOnly: true }])).rejects.toEqual(
      conflictCode("ORDER_EDIT_EMPTIES_INVOICE"),
    ); // wrong value: 200 and an invoice billing nothing
    expect(await newRows(s)).toEqual([]);
    const a = await lineOf(s.lineA.id);
    expect({ status: a.status, qty: Number(a.qty) }).toEqual({ status: "DELIVERED", qty: 10 });
    expect(await invoiceQtyOf(s, s.pA.id)).toBe(10);
    await expectParity(s);
  }, 90_000);

  // --- W-2628: a deposit cut below what was paid ------------------------------------------------------------------------

  /** A CONFIRMED order of 20 x A at $5, nothing delivered, its SENT 50% deposit invoice (100.00) with 60.00 paid on it. */
  async function depositSale(opts: { on?: boolean; check?: boolean } = {}) {
    const s = await seed({ on: opts.on, pickup: true, qA: 20, paid: 60 });
    await prisma.invoice.update({
      where: { id: s.invoice!.id },
      data: { status: "SENT", depositPercent: 50 },
    });
    if (opts.check)
      await prisma.invoicePayment.updateMany({
        where: { invoiceId: s.invoice!.id },
        data: { method: "CHECK", status: "PENDING" },
      });
    return s;
  }
  const depositMoney = async (s: Seeded) => {
    const inv = await prisma.invoice.findUniqueOrThrow({ where: { id: s.invoice!.id } });
    const paid = await prisma.invoicePayment.findMany({ where: { invoiceId: inv.id } });
    const credit = await prisma.advancePayment.findMany({ where: { tenantId: s.tenantId } });
    return {
      total: Number(inv.total),
      status: inv.status,
      paid: paid.map((p) => Number(p.amount)),
      credit: credit.map((a) => Number(a.amount)),
    };
  };

  it("W-2628: an office cut of an invoice-led deposit sale below what was paid: Paid, the difference kept as credit", async () => {
    const s = await depositSale();
    await edit(s, [{ id: s.lineA.id, qty: 8 }], "OPERATOR");
    // Before: SENT, payment 60.00 on a 40.00 invoice, no credit.
    expect(await depositMoney(s)).toEqual({ total: 40, status: "PAID", paid: [40], credit: [20] });
  }, 90_000);

  it("W-2628: a delivery fee lowered on a delivered, paid sale: Paid, the difference kept as credit", async () => {
    const s = await seed({ paid: 60 });
    const fee = { shippingFee: 10, total: 60 };
    await prisma.order.update({ where: { id: s.order.id }, data: fee });
    await prisma.invoice.update({ where: { id: s.invoice!.id }, data: fee });
    await tenantCtx.run(s.tenantId, () =>
      orders.updateOrderItems(
        s.order.id,
        { replaceAll: false, items: [{ id: s.lineA.id, qty: 10 }], shippingFee: 0 },
        s.principal("OPERATOR"),
      ),
    ); // Before: 409 ORDER_EDIT_WOULD_OVERPAY
    expect(await depositMoney(s)).toEqual({ total: 50, status: "PAID", paid: [50], credit: [10] });
  }, 90_000);

  it("W-2628: an uncleared check holds that cut: 409 and nothing written", async () => {
    const s = await depositSale({ check: true });
    const before = await depositMoney(s);
    await expect(edit(s, [{ id: s.lineA.id, qty: 8 }], "OPERATOR")).rejects.toEqual(
      conflictCode("ORDER_EDIT_WOULD_OVERPAY"),
    );
    expect(await depositMoney(s)).toEqual(before);
    expect(Number((await lineOf(s.lineA.id)).qty)).toBe(20);
  }, 90_000);

  it("W-2628 guard: with the switch off the deposit money stays as before", async () => {
    const s = await depositSale({ on: false });
    await edit(s, [{ id: s.lineA.id, qty: 8 }], "OPERATOR");
    expect(await depositMoney(s)).toEqual({ total: 40, status: "SENT", paid: [60], credit: [] });
  }, 90_000);
});
