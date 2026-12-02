/**
 * IF-1S PR 2 (decision 2026-12-01, "Failing tests: PR 2 — engine"), real Postgres, with a REAL OrdersService over a REAL
 * InvoicesService and ReturnsService: an invoice-led sale's shipped line is billed down ("kept": no stock row) or corrected
 * ("came back": one SALE row returns the pieces), a DELIVERED line with no delivered figure is refused, and DELIVERED joins
 * the correction lock class when the decider can answer CORRECT there (R-681).
 *
 * The switch (`invoices.editMovesStock`) is on through the orders service's own `featureConfig` read (no registry row: the
 * owner's v1 hold), per tenant; the "switch off" cases read "unset", which is what every live tenant reads today.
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
import { orderStockReference } from "./order-stock";
import { OFFICE_MARKED_NOTE } from "./office-evidence-completion";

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
    const dA = opts.dA ?? 10;
    const lines = [
      { product: pA, qty: opts.qA ?? 10, price: 5, d: dA },
      ...(opts.withB ? [{ product: pB, qty: 5, price: 4, d: opts.withB.d }] : []),
    ];
    const total = lines.reduce((s, l) => s + l.qty * l.price, 0);
    const order = await prisma.order.create({
      data: {
        customerId: customer.id,
        status: opts.partial ? "PARTIALLY_DELIVERED" : "DELIVERED",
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
          status: opts.partial && l.d < l.qty ? "PARTIAL" : "DELIVERED",
          qty: l.qty,
          deliveredQty: l.d,
          invoicedQty: opts.noInvoice ? 0 : l.qty,
          unitPrice: l.price,
          subtotal: l.qty * l.price,
        },
      });
      items.push(li);
      if (l.d > 0)
        await prisma.deliveryMutation.create({
          data: {
            tenantId,
            orderId: order.id,
            orderItemId: li.id,
            productId: l.product.id,
            routeRunStopId: null,
            driverId: null,
            type: "DELIVERED",
            quantityDelivered: l.d,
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
            status: "SENT",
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
    await expect(
      edit(s, [{ id: s.lineA.id, qty: 8, correctDelivered: true }], "OPERATOR"),
    ).rejects.toMatchObject({ status: 409 });
    expect(await newRows(s)).toEqual([]);
    await expectParity(s);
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

  it("delivered-0 (a): no line has a delivered figure, cut 10 to 8: 409 ORDER_DELIVERY_QUANTITIES_MISSING, 0 rows", async () => {
    const s = await seed({ dA: 0 });
    await expect(edit(s, [{ id: s.lineA.id, qty: 8 }])).rejects.toEqual(
      conflictCode("ORDER_DELIVERY_QUANTITIES_MISSING"),
    ); // wrong value: 200 with a +2 row
    expect(await newRows(s)).toEqual([]);
    await expectParity(s);
  }, 90_000);

  it("delivered-0 (b): A delivered, B has delivered 0, cut B 5 to 3: 409 ORDER_DELIVERY_QUANTITIES_MISSING, 0 rows", async () => {
    const s = await seed({ withB: { d: 0 } });
    await expect(edit(s, [{ id: s.lineB!.id, qty: 3 }])).rejects.toEqual(
      conflictCode("ORDER_DELIVERY_QUANTITIES_MISSING"),
    ); // wrong values: 200 with a +2 row (B1063), or 409 ORDER_CHANGED_DURING_EDIT
    expect(await newRows(s)).toEqual([]);
    await expectParity(s);
  }, 90_000);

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

  it("guard: a kept cut that takes the total below the amount paid: 409 ORDER_EDIT_WOULD_OVERPAY, 0 stock rows", async () => {
    const s = await seed({ paid: 50 });
    await expect(edit(s, [{ id: s.lineA.id, qty: 8, billOnly: true }])).rejects.toEqual(
      conflictCode("ORDER_EDIT_WOULD_OVERPAY"),
    );
    expect(await newRows(s)).toEqual([]);
    expect(Number((await lineOf(s.lineA.id)).qty)).toBe(10);
    await expectParity(s);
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

  it("Amendment 1, switch off, order-led {qty 2, delivered 4}: an office return of 3 is taken (stock +3), billed first: refund never above the 2 billed pieces (10.00)", async () => {
    const s = await seed({ on: false, qA: 2, dA: 4 });
    const r = await officeReturn(s, 3); // master: 400 (the cap read qty 2)
    expect(await returnedOf(s)).toBe(3);
    expect(r).toEqual({ neverBilled: 0, estimate: 10 }); // wrong value: 15.00 (a refund for a piece nobody paid for)
  }, 90_000);

  it("Amendment 1, switch off, order-led {qty 2, delivered 4}: a return of 5 is a 400, no RETURN row", async () => {
    const s = await seed({ on: false, qA: 2, dA: 4 });
    await expect(truckReturn(s, 5)).rejects.toMatchObject({ status: 400 });
    expect(await returnedOf(s)).toBe(0);
  }, 90_000);

  // --- R-738 MINOR 1 (fix round): the never-invoiced refund branch counts what the order's other live returns already took --

  /** A STANDARD return of `qty` x A created by `role`, approved, received with restock, then refunded; the claimed refundAmount. */
  /** A STANDARD return of `qty` x A created by `role`, approved and received with restock (not refunded); its id. */
  async function receivedReturn(s: Seeded, qty: number, role: "OPERATOR" | "DRIVER") {
    const created: any = await tenantCtx.run(s.tenantId, () =>
      returnsService.create(
        { orderId: s.order.id, reason: "EXCESS_ORDER", items: [{ productId: s.pA.id, qty }] },
        s.users[role],
        role,
      ),
    );
    await tenantCtx.run(s.tenantId, () => returnsService.approve(created.id));
    await tenantCtx.run(s.tenantId, () =>
      returnsService.receive(created.id, s.users.OPERATOR, { restock: true }),
    );
    return created.id as string;
  }
  /** Refunds a received return as store credit; the claimed Return.refundAmount. */
  async function refundOf(s: Seeded, returnId: string) {
    await tenantCtx.run(s.tenantId, () =>
      returnsService.processRefund(
        returnId,
        { method: "CREDIT_NOTE" } as any,
        s.principal("TENANT_ADMIN"),
      ),
    );
    const row: any = await prisma.return.findUniqueOrThrow({ where: { id: returnId } });
    return Number(row.refundAmount ?? 0);
  }
  const refundedReturn = async (s: Seeded, qty: number, role: "OPERATOR" | "DRIVER") =>
    refundOf(s, await receivedReturn(s, qty, role));

  it("R-738: never invoiced {qty 2, delivered 4} at 5.00: two office returns of 2, each refunded: 10.00 then 0.00", async () => {
    const s = await seed({ on: false, qA: 2, dA: 4, noInvoice: true });
    expect(await refundedReturn(s, 2, "OPERATOR")).toBe(10);
    expect(await refundedReturn(s, 2, "OPERATOR")).toBe(0); // wrong value: 10.00 (20.00 against a 10.00 line)
    expect(await returnedOf(s)).toBe(4);
  }, 90_000);

  it("R-738: never invoiced {qty 2, delivered 4}: a truck return of 2 (never billed, 0.00), then an office return of 2: 10.00", async () => {
    const s = await seed({ on: false, qA: 2, dA: 4, noInvoice: true });
    expect(await refundedReturn(s, 2, "DRIVER")).toBe(0);
    expect(await refundedReturn(s, 2, "OPERATOR")).toBe(10);
  }, 90_000);

  it("R-738: never invoiced {qty 2, delivered 4}: an office return of 1, then 3: 5.00 then 5.00", async () => {
    const s = await seed({ on: false, qA: 2, dA: 4, noInvoice: true });
    expect(await refundedReturn(s, 1, "OPERATOR")).toBe(5);
    expect(await refundedReturn(s, 3, "OPERATOR")).toBe(5); // wrong value: 10.00 (15.00 in all)
  }, 90_000);

  it("R-738: never invoiced {qty 2, delivered 4}: two office returns of 2 received, refunded LATER one first: 0.00, then the earlier 10.00", async () => {
    const s = await seed({ on: false, qA: 2, dA: 4, noInvoice: true });
    const first = await receivedReturn(s, 2, "OPERATOR");
    const second = await receivedReturn(s, 2, "OPERATOR");
    expect(await refundOf(s, second)).toBe(0); // the earlier return holds the 2 billed pieces, refunded or not
    expect(await refundOf(s, first)).toBe(10); // wrong value ("every other return"): 0.00, so 0.00 in all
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
});
