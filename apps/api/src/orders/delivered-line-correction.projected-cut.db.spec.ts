/**
 * W-1726 PR1, real Postgres, THROUGH OrdersService.updateOrderItems with a REAL InvoicesService: the projected cut. An
 * admin cuts a delivered line down to what a fully cash-paid invoice already bills (the other, unsent draft is voided),
 * the paid invoice is not touched, and every shape that could move money refuses with nothing written. Harness of
 * delivered-line-correction.routing.db.spec.ts. Acme figures only.
 *
 * Collected only by jest.db.config.js. SAFETY: one throwaway `qa-w1726-<run>` tenant approved by `assertTestTenant`.
 */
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
import { InvoicesService } from "../invoices/invoices.service";
import { lockedCopy } from "./delivered-line-copy";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

interface InvSpec {
  status: "PAID" | "DRAFT" | "VOID" | "WRITTEN_OFF" | "SENT";
  qty: number;
  unitPrice?: number;
  /** Cash recorded on it (a PAID invoice carries its whole total). */
  paid?: number;
  /** A CREDIT_NOTE application row of this amount (a credit-funded invoice). */
  creditApplied?: number;
}

describeDb("W-1726 PR1: the projected cut of a delivered line", () => {
  let pool: Pool;
  let raw: PrismaClient;
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let orders: any;
  let invoiceLedOn = false;
  const run = randomUUID().slice(0, 8);
  const slug = assertTestTenant(
    `qa-w1726-${run}`,
    "delivered-line-correction.projected-cut.db.spec.ts",
  );
  let tenantId = "";
  let adminUserId = "";
  const userIds: string[] = [];
  const customerIds: string[] = [];
  const productIds: string[] = [];
  const orderIds: string[] = [];
  const invoiceIds: string[] = [];
  const creditNoteIds: string[] = [];

  const admin = (): JwtPayload =>
    ({
      sub: adminUserId,
      username: `admin-${run}`,
      role: "TENANT_ADMIN",
      status: "ACTIVE",
      forcePasswordChange: false,
      tenantId,
      tenantSlug: slug,
    }) as JwtPayload;
  const edit = (orderId: string, dto: any) =>
    tenantCtx.run(tenantId, () => orders.updateOrderItems(orderId, dto, admin()));
  const cutDto = (lineId: string, qty: number, extra: Record<string, unknown> = {}) => ({
    replaceAll: false,
    items: [{ id: lineId, qty, correctDelivered: true, ...extra }],
  });

  /** One order, one delivered line (office-delivered in full), and the invoices that bill it. */
  async function world(o: {
    status?: "PARTIALLY_DELIVERED" | "DELIVERED" | "CONFIRMED";
    qty: number;
    invoiced: number;
    invoices: InvSpec[];
    deliveredQty?: number;
  }) {
    const n = customerIds.length;
    const u = await raw.user.create({
      data: {
        email: `c${n}-${run}@example.test`,
        username: `c${n}-${run}`,
        role: "CUSTOMER",
        tenantId,
      },
    });
    userIds.push(u.id);
    const c = await raw.customer.create({
      data: { userId: u.id, businessName: "Acme Retail", contactName: "Tester", tenantId },
    });
    customerIds.push(c.id);
    const p = await raw.product.create({
      data: {
        name: `w1726 cola ${run} #${productIds.length + 1}`,
        unit: "ea",
        pricePerUnit: "10.00",
        currentStock: "90",
        tenantId,
      },
    });
    productIds.push(p.id);
    const total = (o.qty * 10).toFixed(2);
    const delivered = o.deliveredQty ?? o.qty;
    const ord = await raw.order.create({
      data: {
        customerId: c.id,
        tenantId,
        status: o.status ?? "PARTIALLY_DELIVERED",
        subtotal: total,
        total,
        lineItems: {
          create: [
            {
              tenantId,
              productId: p.id,
              qty: o.qty,
              deliveredQty: delivered,
              invoicedQty: o.invoiced,
              unitPrice: "10.00",
              subtotal: total,
            },
          ],
        },
      },
      include: { lineItems: true },
    });
    orderIds.push(ord.id);
    const li = ord.lineItems[0];
    await raw.deliveryMutation.create({
      data: {
        orderId: ord.id,
        orderItemId: li.id,
        productId: p.id,
        routeRunStopId: null,
        driverId: null,
        type: "DELIVERED",
        quantityDelivered: delivered,
        note: "OFFICE_MARKED",
        tenantId,
      },
    });
    const invs: Array<{ id: string; itemId: string }> = [];
    for (const s of o.invoices) {
      const up = s.unitPrice ?? 10;
      const t = (s.qty * up).toFixed(2);
      const inv = await raw.invoice.create({
        data: {
          tenantId,
          customerId: c.id,
          orderId: ord.id,
          invoiceNumber: `INV-${randomUUID().slice(0, 8)}`,
          status: s.status,
          subtotal: t,
          total: t,
          items: {
            create: [
              {
                tenantId,
                orderItemId: li.id,
                productId: p.id,
                description: "cola",
                qty: s.qty,
                unitPrice: up.toFixed(2),
                subtotal: t,
              },
            ],
          } as any,
        },
        include: { items: true },
      });
      invoiceIds.push(inv.id);
      invs.push({ id: inv.id, itemId: inv.items[0].id });
      if (s.paid)
        await raw.invoicePayment.create({
          data: {
            tenantId,
            invoiceId: inv.id,
            amount: s.paid.toFixed(2),
            method: "CASH",
            status: "PAID",
          } as any,
        });
      if (s.creditApplied)
        await raw.invoicePayment.create({
          data: {
            tenantId,
            invoiceId: inv.id,
            amount: s.creditApplied.toFixed(2),
            method: "CREDIT_NOTE",
            status: "PAID",
          } as any,
        });
    }
    return { o: ord, li, invs, customerId: c.id, productId: p.id };
  }
  /** A live adjustment note against one invoice line (`qty` of it, `amount` net). */
  async function creditNote(
    w: { customerId: string },
    inv: { id: string; itemId: string },
    qty: number,
    amount: number,
  ) {
    const cn = await raw.creditNote.create({
      data: {
        tenantId,
        customerId: w.customerId,
        invoiceId: inv.id,
        creditNoteNumber: `CN-${randomUUID().slice(0, 8)}`,
        amount: amount.toFixed(2),
        status: "ISSUED",
        items: {
          create: [{ tenantId, invoiceItemId: inv.itemId, qty, amount: amount.toFixed(2) }],
        },
      } as any,
    });
    creditNoteIds.push(cn.id);
  }

  /** Everything a cut may not move unless the case says so. */
  const snapshot = async (orderId: string, productId: string) => ({
    order: await raw.order.findUniqueOrThrow({
      where: { id: orderId },
      select: { subtotal: true, total: true, status: true },
    }),
    lines: await raw.orderItem.findMany({ where: { orderId }, orderBy: { id: "asc" } }),
    invoices: await raw.invoice.findMany({ where: { orderId }, orderBy: { id: "asc" } }),
    items: await raw.invoiceItem.findMany({
      where: { invoice: { orderId } },
      orderBy: { id: "asc" },
    }),
    payments: await raw.invoicePayment.findMany({
      where: { invoice: { orderId } },
      orderBy: { id: "asc" },
    }),
    stock: Number((await raw.product.findUniqueOrThrow({ where: { id: productId } })).currentStock),
    movements: await raw.stockMovement.count({ where: { productId } }),
    creditNotes: await raw.creditNote.count({ where: { tenantId } }),
    outbound: await raw.emailDelivery.count({ where: { tenantId } }),
  });
  const lineOf = (id: string) => raw.orderItem.findUniqueOrThrow({ where: { id } });
  const invoiceOf = (id: string) => raw.invoice.findUniqueOrThrow({ where: { id } });
  /** What a cut writes, in figures worth reporting (observe and report: never asserted before it was seen). */
  const observed = async (label: string, orderId: string, productId: string, lineId: string) => {
    const l = await lineOf(lineId);
    // eslint-disable-next-line no-console
    console.log(
      `W-1726 observed ${label}: qty ${l.qty} deliveredQty ${l.deliveredQty} invoicedQty ${l.invoicedQty} ` +
        `stock ${await raw.product.findUniqueOrThrow({ where: { id: productId } }).then((p) => p.currentStock)} ` +
        `movements ${await raw.stockMovement.count({ where: { productId } })} ` +
        `revisions ${await raw.orderRevision.count({ where: { orderId } })}`,
    );
  };
  const refusal = (code: string) => ({ status: 409, response: expect.objectContaining({ code }) });

  beforeAll(async () => {
    pool = new Pool({ connectionString: requireLocalDatabaseUrl() });
    raw = new PrismaClient({ adapter: new PrismaPg(pool) });
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();
    const systemConfig = new SystemConfigService(
      prisma,
      new EncryptionService({ get: () => undefined } as any),
    );
    const anyMethod = new Proxy(
      {},
      { get: (_t, prop) => (prop === "then" || typeof prop === "symbol" ? undefined : jest.fn()) },
    );
    const invoices: any = Object.assign(Object.create(InvoicesService.prototype), {
      prisma,
      creditNotes: { settleOrderCreditsInTx: async () => ({ applied: 0, unapplied: 0 }) },
      authority: { can: async () => false },
      ledger: anyMethod,
      gateway: anyMethod,
      commissionEngine: { syncInvoiceCommissionSafe: async () => undefined },
      logger: new Logger("w1726-invoices"),
    });
    orders = Object.assign(Object.create(OrdersService.prototype), {
      prisma,
      gateway: { emitOrderStatusChanged: jest.fn(), emitOrderCreated: jest.fn() },
      systemConfig,
      featureConfig: { getEffectiveMode: async () => (invoiceLedOn ? "on" : "off") },
      entitlements: { hasFlag: async () => true },
      sellingRestrictions: {
        getPolicy: async () => ({ enabled: false, addressPrecedence: "BILLING_FIRST" }),
        assertLinesSellable: async () => undefined,
      },
      authGuard: { assertAuthorizedOrThrow: async () => undefined },
      promotionsService: { activeForCatalog: async () => [] },
      tenantCtx,
      invoicesService: invoices,
      logger: new Logger(OrdersService.name),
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
    });
    tenantId = (await raw.tenant.create({ data: { slug, name: `w1726 ${slug}` } })).id;
    const a = await raw.user.create({
      data: {
        email: `a-${run}@example.test`,
        username: `a-${run}`,
        role: "TENANT_ADMIN",
        tenantId,
      },
    });
    userIds.push(a.id);
    adminUserId = a.id;
  }, 120_000);

  afterEach(() => {
    invoiceLedOn = false;
  });

  afterAll(async () => {
    await raw.auditLog.deleteMany({ where: { tenantId } });
    await raw.advancePayment.deleteMany({ where: { customerId: { in: customerIds } } });
    await raw.deliveryMutation.deleteMany({ where: { orderId: { in: orderIds } } });
    await raw.creditNote.deleteMany({ where: { id: { in: creditNoteIds } } });
    await raw.invoicePayment.deleteMany({ where: { invoiceId: { in: invoiceIds } } });
    await raw.invoiceItem.deleteMany({ where: { invoiceId: { in: invoiceIds } } });
    await raw.invoice.deleteMany({ where: { id: { in: invoiceIds } } });
    await raw.orderRevision.deleteMany({ where: { orderId: { in: orderIds } } });
    await raw.orderItem.deleteMany({ where: { orderId: { in: orderIds } } });
    await raw.order.deleteMany({ where: { id: { in: orderIds } } });
    await raw.stockMovement.deleteMany({ where: { productId: { in: productIds } } });
    await raw.product.deleteMany({ where: { id: { in: productIds } } });
    await raw.customer.deleteMany({ where: { id: { in: customerIds } } });
    await raw.user.deleteMany({ where: { id: { in: userIds } } });
    await raw.tenant.deleteMany({ where: { id: tenantId } });
    await prisma?.$disconnect();
    await raw?.$disconnect();
    await pool?.end();
  }, 120_000);

  /** Shape A after the void: L1 40, I1 PAID bills 20, I2 (the unsent draft) VOID. */
  const shapeA = (over: Partial<Parameters<typeof world>[0]> = {}) =>
    world({
      qty: 40,
      invoiced: 20,
      invoices: [
        { status: "PAID", qty: 20, paid: 200 },
        { status: "VOID", qty: 20 },
      ],
      ...over,
    });

  it("shape A, switch off: PARTIALLY_DELIVERED, PAID bills 20, the DRAFT voided; a correctDelivered cut 40 to 20 is accepted", async () => {
    const w = await shapeA();
    const before = await snapshot(w.o.id, w.productId);
    await edit(w.o.id, cutDto(w.li.id, 20));
    const l = await lineOf(w.li.id);
    expect(Number(l.qty)).toBe(20); // wrong value on master: 409 LINE_ALREADY_DELIVERED (SPLIT_BILL)
    const i1 = await invoiceOf(w.invs[0].id);
    const b1 = before.invoices.find((x) => x.id === i1.id)!;
    expect(Number(i1.total)).toBe(Number(b1.total));
    expect(i1.status).toBe("PAID");
    expect(Number(i1.total)).toBe(200);
    const after = await snapshot(w.o.id, w.productId);
    expect(after.payments).toEqual(before.payments);
    // the rebuild rewrites the paid invoice's rows in place (description, position, stamp); its figures stay
    const figures = (r: typeof after) =>
      r.items
        .filter((x) => x.invoiceId === i1.id)
        .map((x) => ({
          id: x.id,
          line: x.orderItemId,
          qty: x.qty,
          price: x.unitPrice,
          sub: x.subtotal,
        }));
    expect(figures(after)).toEqual(figures(before));
    expect(after.items.filter((x) => x.invoiceId === i1.id)).toHaveLength(1);
    expect(after.creditNotes).toBe(before.creditNotes);
    expect(after.outbound).toBe(before.outbound);
    await observed("shape A", w.o.id, w.productId, w.li.id);
  }, 60_000);

  it("shape C1: line 201, cash-PAID invoice bills 200, cut to 200 is accepted, invoice unchanged", async () => {
    const w = await world({
      qty: 201,
      invoiced: 200,
      invoices: [{ status: "PAID", qty: 200, paid: 2000 }],
    });
    await edit(w.o.id, cutDto(w.li.id, 200));
    expect(Number((await lineOf(w.li.id)).qty)).toBe(200); // wrong value on master: 409 SPLIT_BILL
    const inv = await invoiceOf(w.invs[0].id);
    expect(Number(inv.total)).toBe(2000);
    expect(inv.status).toBe("PAID");
    await observed("shape C1", w.o.id, w.productId, w.li.id);
  }, 60_000);

  it("shape C2 (a1): cut 40 to 15 under a cash-PAID invoice billing 20 is accepted (W-1900): PAID at 150.00, one sourced advance of 50.00", async () => {
    const w = await shapeA();
    await edit(w.o.id, cutDto(w.li.id, 15)); // wrong value before W-1900: 409 ORDER_EDIT_WOULD_OVERPAY (CORRECT_OVERPAY_MESSAGE)
    expect(Number((await lineOf(w.li.id)).qty)).toBe(15);
    const inv = await invoiceOf(w.invs[0].id);
    expect([Number(inv.total), inv.status]).toEqual([150, "PAID"]);
    const [row] = await raw.invoicePayment.findMany({ where: { invoiceId: inv.id } });
    expect(Number(row.amount)).toBe(150);
    const advances = await raw.advancePayment.findMany({ where: { customerId: w.customerId } });
    expect(advances.map((a) => [Number(a.amount), a.sourcePaymentId])).toEqual([[50, row.id]]);
  }, 60_000);

  it("R1: the PAID invoice is priced under the order; cut 40 to 20 is 409 ORDER_INVOICES_NEED_REVIEW and nothing is written", async () => {
    const w = await world({
      qty: 40,
      invoiced: 20,
      invoices: [
        { status: "PAID", qty: 20, unitPrice: 9, paid: 180 },
        { status: "VOID", qty: 20 },
      ],
    });
    const before = await snapshot(w.o.id, w.productId);
    await expect(edit(w.o.id, cutDto(w.li.id, 20))).rejects.toMatchObject(
      refusal("ORDER_INVOICES_NEED_REVIEW"), // wrong value on master: LINE_ALREADY_DELIVERED
    );
    expect(await snapshot(w.o.id, w.productId)).toEqual(before);
  }, 60_000);

  it("switch on: a DELIVERED order (draft voided) cut 40 to 20 is accepted, PAID invoice unchanged", async () => {
    invoiceLedOn = true;
    const w = await shapeA({ status: "DELIVERED" });
    await edit(w.o.id, cutDto(w.li.id, 20));
    expect(Number((await lineOf(w.li.id)).qty)).toBe(20); // wrong value on master: 409 SPLIT_BILL
    const inv = await invoiceOf(w.invs[0].id);
    expect(Number(inv.total)).toBe(200);
    expect(inv.status).toBe("PAID");
    await observed("switch on, DELIVERED", w.o.id, w.productId, w.li.id);
  }, 60_000);

  it("B1652: an invoice-led edit that reaches the restate with a WRITTEN_OFF invoice refuses with the written-off sentence", async () => {
    invoiceLedOn = true;
    const w = await world({
      status: "PARTIALLY_DELIVERED",
      qty: 10,
      invoiced: 10,
      invoices: [{ status: "WRITTEN_OFF", qty: 10 }],
    });
    // a second, undelivered line: the order reads partly invoiced, so the :2204 written-off guard does not judge the edit
    const extra = await raw.orderItem.create({
      data: {
        tenantId,
        orderId: w.o.id,
        productId: w.productId,
        qty: 5,
        deliveredQty: 0,
        unitPrice: "10.00",
        subtotal: "50.00",
      },
    });
    const before = await snapshot(w.o.id, w.productId);
    const err: any = await edit(w.o.id, {
      replaceAll: false,
      items: [{ id: extra.id, qty: 6 }],
    }).catch((e) => e);
    // eslint-disable-next-line no-console
    console.log(
      `W-1726 observed B1652 body: ${err?.status} ${JSON.stringify(err?.response ?? String(err))}`,
    );
    expect(err?.status).toBe(409);
    expect(err.response).toMatchObject({
      code: "INVOICE_ALREADY_WRITTEN_OFF", // wrong value on master: ORDER_INVOICES_NEED_REVIEW
      message: expect.stringContaining("was written off"),
    });
    expect(await snapshot(w.o.id, w.productId)).toEqual(before);
  }, 60_000);

  describe("guards: shapes that keep today's SPLIT_BILL or refusal", () => {
    it("R2 credited: cut 40 to 18 of a line billed 20 that a live adjustment note credits for 2 keeps 409 SPLIT_BILL; the invoice keeps 20", async () => {
      const w = await shapeA();
      await creditNote(w, w.invs[0], 2, 20);
      const before = await snapshot(w.o.id, w.productId);
      await expect(edit(w.o.id, cutDto(w.li.id, 18))).rejects.toMatchObject({
        status: 409,
        response: {
          code: "LINE_ALREADY_DELIVERED",
          message: lockedCopy("SPLIT_BILL"),
        },
      });
      expect(await snapshot(w.o.id, w.productId)).toEqual(before);
      expect(Number((await invoiceOf(w.invs[0].id)).total)).toBe(200);
    }, 60_000);

    it("R2 credit-funded (W-2591): applied credit no longer blocks the cut; the invoice stays 200.00 and no money moves", async () => {
      const w = await shapeA({
        invoices: [
          { status: "PAID", qty: 20, paid: 150, creditApplied: 50 },
          { status: "VOID", qty: 20 },
        ],
      });
      const before = await snapshot(w.o.id, w.productId);
      await edit(w.o.id, cutDto(w.li.id, 20)); // before W-2591: 409 LINE_ALREADY_DELIVERED (SPLIT_BILL)
      expect(Number((await lineOf(w.li.id)).qty)).toBe(20);
      const inv = await invoiceOf(w.invs[0].id);
      expect([Number(inv.total), inv.status]).toEqual([200, "PAID"]);
      const after = await snapshot(w.o.id, w.productId);
      expect(after.payments).toEqual(before.payments);
      expect(await raw.advancePayment.count({ where: { customerId: w.customerId } })).toBe(0);
    }, 60_000);

    it("cut before void: cut 40 to 20 while a PAID 20 and a DRAFT 20 share the line; both invoices, the line and stock unchanged", async () => {
      const w = await world({
        qty: 40,
        invoiced: 40,
        invoices: [
          { status: "PAID", qty: 20, paid: 200 },
          { status: "DRAFT", qty: 20 },
        ],
      });
      const before = await snapshot(w.o.id, w.productId);
      const err: any = await edit(w.o.id, cutDto(w.li.id, 20)).catch((e) => e);
      // eslint-disable-next-line no-console
      console.log(
        `W-1726 observed cut-before-void: ${err?.status} ${JSON.stringify(err?.response?.code ?? String(err))}`,
      );
      expect(err?.status).toBe(409);
      expect(await snapshot(w.o.id, w.productId)).toEqual(before);
    }, 60_000);

    it("the credit gate (orders.service.ts) does not refuse a projected cut for a customer with a credit limit", async () => {
      const w = await shapeA();
      await raw.customer.update({
        where: { id: w.customerId },
        data: { creditLimit: "100.00" } as any,
      });
      const err: any = await edit(w.o.id, cutDto(w.li.id, 20)).then(
        () => null,
        (e) => e,
      );
      // eslint-disable-next-line no-console
      console.log(
        `W-1726 observed credit gate: ${err ? JSON.stringify(err.response ?? String(err)) : "not refused"}`,
      );
      expect(err).toBeNull();
    }, 60_000);
  });
});
