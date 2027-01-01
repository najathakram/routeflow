/**
 * W-946r / SA-1149 (SA-992 D2): a delivered line never goes below what was delivered. Real Postgres, test tenant `qa-w946r-*`.
 * D2-1..D2-7 (D2-8 is the structure pin). Red first on rf-bugs' observed values: master billed 3 on a 5-of-5 delivered line.
 */
jest.mock("../invoices/invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({ getOrGenerate: jest.fn() })),
}));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));
jest.mock("../notifications/notifications.service", () => ({
  NotificationsService: jest.fn().mockImplementation(() => ({})),
}));

import { randomUUID } from "crypto";
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { Pool } from "pg";
import { Logger } from "@nestjs/common";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { EncryptionService } from "../common/encryption.service";
import { SystemConfigService } from "../system-config/system-config.service";
import { OrdersService } from "./orders.service";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { Test } from "@nestjs/testing";
import { InvoicesService } from "../invoices/invoices.service";
import { InvoicePdfService } from "../invoices/invoice-pdf.service";
import { RouteFlowGateway } from "../gateways/routeflow.gateway";
import { EmailService } from "../email/email.service";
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
import { entitlementAuthorityFromEntitlements } from "../testing/entitlement-authority-provider";
import { INVOICE_EDIT_STUBS } from "./testing/invoice-edit-stubs";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

describeDb("W-946r quantity floor (SA-1149 D2), real Postgres", () => {
  let pool: Pool;
  let raw: PrismaClient;
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let orders: any;
  let invoices: InvoicesService;
  const run = randomUUID().slice(0, 8);
  const slug = assertTestTenant(`qa-w946r-${run}`, "w946r-qty-floor.db.spec.ts");
  let tenantId = "";
  let operatorUserId = "";
  let buyerUserId = "";
  let driverUserId = "";
  let driverId = "";
  const routeIds: string[] = [];
  const runIds: string[] = [];
  let customerId = "";
  const productIds: string[] = [];
  const orderIds: string[] = [];
  const invoiceIds: string[] = [];
  /** What the (mocked) active promotions endpoint returns; the BOGO case sets it for one edit. */
  let activePromos: any[] = [];

  const principal = (role: "OPERATOR" | "DRIVER", sub: string): JwtPayload =>
    ({
      sub,
      username: `${role.toLowerCase()}-${run}`,
      role,
      status: "ACTIVE",
      forcePasswordChange: false,
      tenantId,
      tenantSlug: slug,
    }) as JwtPayload;

  /** A plain "ea" product (no box, no unit ladder) holding 90 pieces: the order's own 10 are already out. */
  async function product(tag: string, upb: number | null = null) {
    const p = await raw.product.create({
      data: {
        // Product names are unique per tenant (Product_tenant_root_name_active_key): one per call.
        name: `${tag} cola ${run} #${productIds.length + 1}`,
        unit: "ea",
        ...(upb ? { unitsPerBox: upb } : {}),
        pricePerUnit: "1.00",
        currentStock: "90",
        tenantId,
      },
    });
    productIds.push(p.id);
    return p.id;
  }

  const operator = () => principal("OPERATOR", operatorUserId);

  async function order(lines: any | any[], status = "PENDING") {
    const list = Array.isArray(lines) ? lines : [lines];
    const o = await raw.order.create({
      data: {
        customerId,
        tenantId,
        status: status as any,
        subtotal: String(list.reduce((a, l) => a + Number(l.subtotal), 0)),
        total: String(list.reduce((a, l) => a + Number(l.subtotal), 0)),
        lineItems: { create: list.map((l) => ({ tenantId, ...l })) },
      },
      include: { lineItems: true },
    });
    orderIds.push(o.id);
    return o;
  }

  const edit = (orderId: string, dto: any, who: JwtPayload = operator()) =>
    tenantCtx.run(tenantId, () => orders.updateOrderItems(orderId, dto, who));
  /** The whole order as stored: its header money, every line (ids included) and its linked invoices. */
  const snapshot = async (orderId: string) => ({
    header: await raw.order.findUniqueOrThrow({
      where: { id: orderId },
      select: { subtotal: true, total: true, status: true },
    }),
    lines: (await rows(orderId)).map(({ updatedAt: _u, ...l }) => l),
    invoices: await raw.invoice.findMany({
      where: { orderId },
      orderBy: { id: "asc" },
      select: { id: true, status: true, subtotal: true, taxAmount: true, total: true },
    }),
  });
  const rows = (orderId: string) =>
    raw.orderItem.findMany({ where: { orderId }, orderBy: { createdAt: "asc" } });
  const stock = async (id: string) =>
    Number((await raw.product.findUniqueOrThrow({ where: { id } })).currentStock);

  beforeAll(async () => {
    pool = new Pool({ connectionString: requireLocalDatabaseUrl() });
    raw = new PrismaClient({ adapter: new PrismaPg(pool) });
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();
    const m0d = await Test.createTestingModule({
      providers: [
        InvoicesService,
        {
          provide: SellingRestrictionsService,
          useValue: { assertLinesSellable: jest.fn().mockResolvedValue(undefined) },
        },
        EstimatesService,
        NumberingService,
        { provide: PrismaService, useValue: prisma },
        { provide: OrdersService, useValue: {} },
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
        entitlementAuthorityFromEntitlements,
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
    invoices = m0d.get(InvoicesService);
    const systemConfig = new SystemConfigService(
      prisma,
      new EncryptionService({ get: () => undefined } as any),
    );
    orders = Object.assign(Object.create(OrdersService.prototype), {
      prisma,
      gateway: { emitOrderStatusChanged: jest.fn(), emitOrderCreated: jest.fn() },
      systemConfig,
      entitlements: { hasFlag: async () => true },
      sellingRestrictions: {
        getPolicy: async () => ({ enabled: false, addressPrecedence: "BILLING_FIRST" }),
        assertLinesSellable: async () => undefined,
      },
      authGuard: { assertAuthorizedOrThrow: async () => undefined },
      promotionsService: { activeForCatalog: async () => activePromos },
      tenantCtx,
      invoicesService: {
        revertLinkedInvoicesForOrderEdit: async () => undefined,
        resyncOrderInvoicesForEdit: async () => [],
        ...INVOICE_EDIT_STUBS,
        reconcileOrderDraftInvoice: async () => undefined,
      },
      logger: new Logger(OrdersService.name),
      inlineReturns: {},
      creditNotes: { settleOrderCreditsInTx: async () => ({ applied: 0, unapplied: 0 }) },
    });
    tenantId = (await raw.tenant.create({ data: { slug, name: `w946 ${slug}` } })).id;
    operatorUserId = (
      await raw.user.create({
        data: {
          email: `o-${run}@example.test`,
          username: `o-${run}`,
          role: "OPERATOR",
          tenantId,
        },
      })
    ).id;
    buyerUserId = (
      await raw.user.create({
        data: {
          email: `b-${run}@example.test`,
          username: `b-${run}`,
          role: "CUSTOMER",
          tenantId,
        },
      })
    ).id;
    customerId = (
      await raw.customer.create({
        data: { userId: buyerUserId, businessName: "w946 co", contactName: "Tester", tenantId },
      })
    ).id;
    driverUserId = (
      await raw.user.create({
        data: { email: `d-${run}@example.test`, username: `d-${run}`, role: "DRIVER", tenantId },
      })
    ).id;
    driverId = (await raw.driver.create({ data: { userId: driverUserId, tenantId } as any })).id;
  }, 120_000);

  afterAll(async () => {
    await raw.deliveryMutation.deleteMany({ where: { tenantId } });
    await raw.invoice.deleteMany({ where: { id: { in: invoiceIds } } });
    await raw.orderRevision?.deleteMany?.({ where: { orderId: { in: orderIds } } });
    await raw.orderItem.deleteMany({ where: { orderId: { in: orderIds } } });
    await raw.order.deleteMany({ where: { id: { in: orderIds } } });
    await raw.routeRunStop.deleteMany({ where: { routeRunId: { in: runIds } } });
    await raw.routeRun.deleteMany({ where: { id: { in: runIds } } });
    await raw.routeStop.deleteMany({ where: { routeId: { in: routeIds } } });
    await raw.route.deleteMany({ where: { id: { in: routeIds } } });
    await raw.stockMovement.deleteMany({ where: { productId: { in: productIds } } });
    await raw.productUnit.deleteMany({ where: { productId: { in: productIds } } });
    await raw.product.deleteMany({ where: { id: { in: productIds } } });
    await raw.customer.deleteMany({ where: { id: customerId } });
    await raw.driver.deleteMany({ where: { tenantId } });
    await raw.user.deleteMany({
      where: { id: { in: [operatorUserId, buyerUserId, driverUserId] } },
    });
    await raw.tenant.deleteMany({ where: { id: tenantId } });
    await prisma?.$disconnect();
    await raw?.$disconnect();
    await pool?.end();
  }, 120_000);

  const plain = (productId: string, qty: number, deliveredQty = 0) => ({
    productId,
    qty,
    deliveredQty,
    unitPrice: "1.00",
    subtotal: String(qty),
  });

  const delivered = (productId: string, qty = 5, deliveredQty = 5, status = "DELIVERED") =>
    order([plain(productId, qty, deliveredQty)], status);

  /** What the invoice would bill for the order: its created invoice's subtotal and line quantities. */
  async function invoiceFor(orderId: string) {
    await tenantCtx.run(tenantId, () => invoices.createInvoiceFromOrder(orderId));
    const found = await raw.invoice.findMany({ where: { orderId }, include: { items: true } });
    invoiceIds.push(...found.map((i) => i.id));
    return {
      subtotal: Number(found[0].subtotal),
      qtys: found[0].items.map((i: any) => Number(i.quantity ?? i.qty)),
    };
  }

  const LOWER = {
    status: 409,
    response: {
      code: "LINE_ALREADY_DELIVERED",
      message: expect.stringContaining("record a return"),
    },
  };

  it("D2-1: DELIVERED each-unit line 5 of 5, {id, qty:3}: 409, nothing written, the invoice bills 5", async () => {
    const p = await product("d21");
    const o = await delivered(p);
    const before = await snapshot(o.id);
    await expect(edit(o.id, { items: [{ id: o.lineItems[0].id, qty: 3 }] })).rejects.toMatchObject(
      LOWER,
    );
    expect(await snapshot(o.id)).toEqual(before);
    expect(await stock(p)).toBe(90);
    expect(await invoiceFor(o.id)).toEqual({ subtotal: 5, qtys: [5] });
  }, 120_000);

  it("D2-2: a pack-6 line with 6 delivered, pieces 3 (after normalizeBoxesPieces): 409, nothing written", async () => {
    const p = await product("d22", 6);
    const o = await delivered(p, 6, 6);
    const before = await snapshot(o.id);
    await expect(
      edit(o.id, { items: [{ id: o.lineItems[0].id, boxes: 0, pieces: 3 }] }),
    ).rejects.toMatchObject(LOWER);
    expect(await snapshot(o.id)).toEqual(before);
  }, 120_000);

  it("D2-3 (guard): PARTIALLY_DELIVERED 5 ordered / 3 delivered, cut to 2: 409 LINE_ALREADY_DELIVERED, nothing written", async () => {
    const p = await product("d23");
    const o = await delivered(p, 5, 3, "PARTIALLY_DELIVERED");
    const before = await snapshot(o.id);
    let outcome: unknown = "resolved";
    await edit(o.id, { items: [{ id: o.lineItems[0].id, qty: 2 }] }).catch((e) => {
      outcome = { status: e?.status, code: e?.response?.code };
    });
    // Observed on master: PARTIALLY_DELIVERED is already refused with this code, so the row is a guard.
    expect(outcome).toEqual({ status: 409, code: "LINE_ALREADY_DELIVERED" });
    expect(await snapshot(o.id)).toEqual(before);
    expect(await stock(p)).toBe(90);
  }, 120_000);

  it("D2-4 guard: qty 5 (equal) and 7 (increase) are accepted on the delivered line", async () => {
    const p = await product("d24");
    const o = await delivered(p);
    await edit(o.id, { items: [{ id: o.lineItems[0].id, qty: 5 }] });
    expect(Number((await rows(o.id))[0].qty)).toBe(5);
    await edit(o.id, { items: [{ id: o.lineItems[0].id, qty: 7 }] });
    expect(Number((await rows(o.id))[0].qty)).toBe(7);
  }, 120_000);

  it("D2-5 guard: {id, qty:0} writes nothing and is not a 409 (the generic skip)", async () => {
    const p = await product("d25");
    const o = await delivered(p);
    const before = await snapshot(o.id);
    await expect(edit(o.id, { items: [{ id: o.lineItems[0].id, qty: 0 }] })).resolves.not.toThrow();
    expect(await snapshot(o.id)).toEqual(before);
  }, 120_000);

  it("D2-6 guard: boxes 0 pieces 3 on a plain line is ignored: nothing written, no 409", async () => {
    const p = await product("d26");
    const o = await delivered(p);
    // W-3647: a line saved before the column has none, and its first save writes that it has no discount
    // W-3965: nor when its price was chosen; that save writes the line's own createdAt, never "now"
    const pricedAt = o.lineItems[0].createdAt;
    await prisma.orderItem.update({
      where: { id: o.lineItems[0].id },
      data: { lineDiscount: 0, pricedAt },
    });
    const before = await snapshot(o.id);
    await edit(o.id, { items: [{ id: o.lineItems[0].id, boxes: 0, pieces: 3 }] }).catch((e) => {
      throw new Error(`unexpected refusal ${e?.status} ${e?.response?.code}`);
    });
    expect(await snapshot(o.id)).toEqual(before);
  }, 120_000);

  it("D2-7 guard: a line with deliveredQty 0 on a PENDING order is cut to 1 as today", async () => {
    const p = await product("d27");
    const o = await order([plain(p, 5, 0)], "PENDING");
    await edit(o.id, { items: [{ id: o.lineItems[0].id, qty: 1 }] });
    expect(Number((await rows(o.id))[0].qty)).toBe(1);
  }, 120_000);

  it("D2-9/D2-10/D2-11: an over-delivered {q2,d4} line: restated at 2 is 200, raised to 3 is 200, cut to 1 is 409", async () => {
    const p = await product("d29");
    const o = await delivered(p, 2, 4);
    const id = o.lineItems[0].id;
    await edit(o.id, { items: [{ id, qty: 2 }] });
    expect(Number((await rows(o.id))[0].qty)).toBe(2);
    await edit(o.id, { items: [{ id, qty: 3 }] });
    expect(Number((await rows(o.id))[0].qty)).toBe(3);
    const before = await snapshot(o.id);
    await expect(edit(o.id, { items: [{ id, qty: 1 }] })).rejects.toMatchObject(LOWER);
    expect(await snapshot(o.id)).toEqual(before);
  }, 120_000);

  it("D2-12: a fully delivered 10 of 10 cut to 6 is 409, nothing written, stock unmoved (the old b1050 repro-1 cut)", async () => {
    const p = await product("d212");
    const o = await delivered(p, 10, 10);
    const before = await snapshot(o.id);
    await expect(edit(o.id, { items: [{ id: o.lineItems[0].id, qty: 6 }] })).rejects.toMatchObject(
      LOWER,
    );
    expect(await snapshot(o.id)).toEqual(before);
    expect(await stock(p)).toBe(90);
  }, 120_000);

  it("D2-22: a unit-aware (Case of 12) line, 2 cases delivered (24 pieces), cut to 1 case is 409, nothing written; restated at 2 is 200", async () => {
    const p = await product("d213");
    await raw.productUnit.create({
      data: { tenantId, productId: p, label: "Case", factorToBase: 12, price: "12.00" },
    });
    const o = await order(
      {
        productId: p,
        qty: 24,
        boxes: 2,
        pieces: 0,
        unitsPerBox: 12,
        unitLabel: "Case",
        deliveredQty: 24,
        unitPrice: "12.00",
        subtotal: "24.00",
      },
      "DELIVERED",
    );
    const id = o.lineItems[0].id;
    const before = await snapshot(o.id);
    await expect(edit(o.id, { items: [{ id, qty: 1, unitLabel: "Case" }] })).rejects.toMatchObject(
      LOWER,
    );
    expect(await snapshot(o.id)).toEqual(before);
    await edit(o.id, { items: [{ id, qty: 2, unitLabel: "Case" }] });
    expect(Number((await rows(o.id))[0].qty)).toBe(24);
  }, 120_000);

  it("W-3832: a delivered Case moved to a larger Crate at the same price is stored, with its note; to a smaller Pack it is 409, nothing written", async () => {
    const p = await product("d214");
    for (const [label, factorToBase] of [
      ["Case", 12],
      ["Pack", 6],
      ["Crate", 24],
    ] as const)
      await raw.productUnit.create({
        data: { tenantId, productId: p, label, factorToBase, price: "12.00" },
      });
    const line = { productId: p, qty: 12, boxes: 1, pieces: 0, unitsPerBox: 12, unitLabel: "Case" };
    const o = await order(
      { ...line, deliveredQty: 12, unitPrice: "12.00", subtotal: "12.00" },
      "DELIVERED",
    );
    // the body the order edit page sends (note-only-line.table.json)
    const body = {
      id: o.lineItems[0].id,
      action: "UPDATE",
      qty: 1,
      productId: p,
      notes: "Top shelf",
    };
    const before = await snapshot(o.id);
    await expect(edit(o.id, { items: [{ ...body, unitLabel: "Pack" }] })).rejects.toMatchObject(
      LOWER,
    );
    expect(await snapshot(o.id)).toEqual(before);
    await edit(o.id, { items: [{ ...body, unitLabel: "Crate" }] });
    const [after] = await rows(o.id);
    expect(after).toMatchObject({
      unitLabel: "Crate",
      boxes: 1,
      unitsPerBox: 24,
      notes: "Top shelf",
    });
    expect([after.qty, after.unitPrice, after.subtotal].map(Number)).toEqual([24, 12, 12]);
  }, 120_000);

  /** Puts an order on a stop of a finished route, as a route delivery leaves it. */
  async function putOnRoute(orderId: string) {
    const route = await raw.route.create({ data: { name: `w3832 ${run}`, tenantId } as any });
    routeIds.push(route.id);
    const at = { tenantId, stopNumber: 1 };
    const { id: routeStopId } = await raw.routeStop.create({
      data: { ...at, routeId: route.id, customerId } as any,
    });
    const scheduledDate = new Date("2026-11-15T00:00:00.000Z");
    const { id: routeRunId } = await raw.routeRun.create({
      data: { tenantId, routeId: route.id, scheduledDate, status: "COMPLETED", driverId } as any,
    });
    runIds.push(routeRunId);
    const { id: routeRunStopId } = await raw.routeRunStop.create({
      data: { ...at, routeRunId, routeStopId, status: "COMPLETED" } as any,
    });
    await raw.order.update({ where: { id: orderId }, data: { routeRunId, routeRunStopId } });
  }

  it.each([
    ["an old delivered order with no count", "DELIVERED", 0, false, "Pack", null],
    ["a delivered order that counts 6 of 12", "DELIVERED", 6, false, "Pack", null],
    ["an old delivered order with no count", "DELIVERED", 0, false, "Crate", 24],
    ["an undelivered line of a delivered route order", "DELIVERED", 0, true, "Pack", 6],
    ["an undelivered line of a part delivered order", "PARTIALLY_DELIVERED", 0, false, "Pack", 6],
    ["an order not yet delivered", "CONFIRMED", 0, false, "Pack", 6],
  ] as const)(
    "W-3832: %s (%s, %s counted, on a route %s), a Case to a %s at the same price: %s pieces stored (null: 409)",
    async (_name, status, deliveredQty, onRoute, unitLabel, pieces) => {
      const p = await product(`w3832-${status}-${deliveredQty}-${onRoute}-${unitLabel}`);
      for (const [label, factorToBase] of [
        ["Case", 12],
        ["Pack", 6],
        ["Crate", 24],
      ] as const)
        await raw.productUnit.create({
          data: { tenantId, productId: p, label, factorToBase, price: "12.00" },
        });
      const o = await order(
        {
          ...{ productId: p, qty: 12, boxes: 1, pieces: 0, unitsPerBox: 12, unitLabel: "Case" },
          ...{ deliveredQty, unitPrice: "12.00", subtotal: "12.00" },
        },
        status,
      );
      if (onRoute) await putOnRoute(o.id);
      const { id } = o.lineItems[0];
      const before = await snapshot(o.id);
      const save = edit(o.id, {
        items: [{ id, action: "UPDATE", qty: 1, productId: p, notes: "Top shelf", unitLabel }],
      });
      if (pieces === null) {
        await expect(save).rejects.toMatchObject(LOWER);
        expect(await snapshot(o.id)).toEqual(before);
      } else {
        await save;
        const [after] = await rows(o.id);
        expect(after).toMatchObject({ unitLabel, notes: "Top shelf" });
        expect([after.qty, after.subtotal].map(Number)).toEqual([pieces, 12]);
      }
    },
    120_000,
  );

  // ---- SA-1149 amended 17:23Z: a replace-all off the carry that would delete a delivered line (reopened order, route order) ----
  const DELIVERED_LINES = {
    status: 409,
    response: {
      code: "LINES_REPLACE_AFTER_DELIVERY", // SA-1536 (ae): the head's answer for every sender of a full list
      message: expect.stringContaining("Change its lines one at a time"),
    },
  };
  const driver = () => principal("DRIVER", driverUserId);
  const replace = (orderId: string, items: any[], who: JwtPayload = operator()) =>
    edit(orderId, { replaceAll: true, items }, who);
  const full = (productId: string, qty: number) => ({ productId, qty, unitPrice: "1.00" });

  it("D2-13 (B1167 re-pin a): a reopened (CONFIRMED) order, line {10, d10}, staff replace-all to [6] is 409 LINES_REPLACE_AFTER_DELIVERY, nothing written, stock 90", async () => {
    const p = await product("d213b");
    const o = await delivered(p, 10, 10, "CONFIRMED");
    const before = await snapshot(o.id);
    await expect(replace(o.id, [full(p, 6)])).rejects.toMatchObject(DELIVERED_LINES);
    expect(await snapshot(o.id)).toEqual(before);
    expect(await stock(p)).toBe(90);
  }, 120_000);

  it("D2-14 (guard): DELIVERED, non-route, no records, {10, d10}, staff replace-all to [12]: 409 LINES_REPLACE_AFTER_DELIVERY (W-871 refuses first), nothing written", async () => {
    const p = await product("d214");
    const o = await delivered(p, 10, 10);
    let outcome: unknown = "resolved";
    await replace(o.id, [full(p, 12)]).catch((e) => {
      outcome = { status: e?.status, code: e?.response?.code };
    });
    const lines = await rows(o.id);
    expect({
      outcome,
      lines: lines.map((l) => [Number(l.qty), Number(l.deliveredQty)]),
      stock: await stock(p),
    }).toEqual({
      outcome: { status: 409, code: "LINES_REPLACE_AFTER_DELIVERY" },
      lines: [[10, 10]],
      stock: 90,
    });
  }, 120_000);

  it("D2-15: a PENDING (reopened) route order with a delivered line, the driver's full list is 409 LINES_REPLACE_AFTER_DELIVERY", async () => {
    const p = await product("d215");
    const o = await delivered(p, 10, 4, "PENDING");
    const route = await raw.route.create({ data: { name: `d215 ${run}`, tenantId } as any });
    routeIds.push(route.id);
    const routeStop = await raw.routeStop.create({
      data: { tenantId, routeId: route.id, stopNumber: 1, customerId } as any,
    });
    const rr = await raw.routeRun.create({
      data: {
        tenantId,
        routeId: route.id,
        scheduledDate: new Date("2026-11-15T00:00:00.000Z"),
        status: "IN_PROGRESS" as any,
        driverId,
      },
    });
    runIds.push(rr.id);
    const stop = await raw.routeRunStop.create({
      data: {
        tenantId,
        routeRunId: rr.id,
        routeStopId: routeStop.id,
        stopNumber: 1,
        status: "PENDING" as any,
      } as any,
    });
    await raw.order.update({
      where: { id: o.id },
      data: { routeRunId: rr.id, routeRunStopId: stop.id },
    });
    // The evidence a route delivery writes: a DeliveryMutation for the line with quantityDelivered 4 (the column
    // without its rows is a shape no writer produces).
    const evidence = await raw.deliveryMutation.create({
      data: {
        tenantId,
        orderId: o.id,
        orderItemId: o.lineItems[0].id,
        productId: p,
        routeRunStopId: stop.id,
        type: "DELIVERED",
        qty: "4",
        quantityDelivered: "4",
      } as any,
    });
    const before = await snapshot(o.id);
    await expect(replace(o.id, [full(p, 10)], driver())).rejects.toMatchObject(DELIVERED_LINES);
    expect(await snapshot(o.id)).toEqual(before);
    const after = await raw.deliveryMutation.findMany({ where: { orderId: o.id } });
    expect(after.map((m) => [m.id, m.orderItemId])).toEqual([[evidence.id, o.lineItems[0].id]]);
  }, 120_000);

  it("D2-16 guard: a PENDING order whose lines all have d 0: staff replace-all is accepted as today", async () => {
    const p = await product("d216");
    const o = await delivered(p, 5, 0, "PENDING");
    await replace(o.id, [full(p, 4)]);
    expect((await rows(o.id)).map((l) => Number(l.qty))).toEqual([4]);
  }, 120_000);

  it("D2-17 guard: a CANCELLED delivered line does not trigger the refusal", async () => {
    const p = await product("d217a");
    const p2 = await product("d217b");
    const o = await order(
      [{ ...plain(p, 5, 5), status: "CANCELLED" }, plain(p2, 5, 0)],
      "CONFIRMED",
    );
    await replace(o.id, [full(p2, 4)]);
    expect((await rows(o.id)).some((l) => Number(l.qty) === 4)).toBe(true);
  }, 120_000);

  it("D2-18: DELIVERED, non-route, no records, x (d5) and y: a replace-all to [y] only (x omitted) is 409 LINES_REPLACE_AFTER_DELIVERY (guard: W-871 is the refuser)", async () => {
    const x = await product("d218x");
    const y = await product("d218y");
    const o = await order([plain(x, 5, 5), plain(y, 5, 0)], "DELIVERED");
    const before = await snapshot(o.id);
    let outcome: unknown = "resolved";
    await replace(o.id, [full(y, 5)]).catch((e) => {
      outcome = { status: e?.status, code: e?.response?.code };
    });
    expect(outcome).toEqual({ status: 409, code: "LINES_REPLACE_AFTER_DELIVERY" });
    expect(await snapshot(o.id)).toEqual(before);
  }, 120_000);

  it("D2-19 guard: PARTIALLY_DELIVERED with a d3 line: a staff replace-all is 409 as before (B1234)", async () => {
    const p = await product("d219");
    const o = await delivered(p, 5, 3, "PARTIALLY_DELIVERED");
    await expect(replace(o.id, [full(p, 5)])).rejects.toMatchObject({
      status: 409,
      response: { code: "LINE_ALREADY_DELIVERED" },
    });
  }, 120_000);

  it("D2-20 guard: a reopened (CONFIRMED) order, d10 line, per-line {id, qty:12}: 200, id and stamp kept", async () => {
    const p = await product("d220");
    const o = await delivered(p, 10, 10, "CONFIRMED");
    const id = o.lineItems[0].id;
    await edit(o.id, { items: [{ id, qty: 12 }] });
    const line = (await rows(o.id))[0];
    expect([line.id, Number(line.qty), Number(line.deliveredQty)]).toEqual([id, 12, 10]);
  }, 120_000);
});
