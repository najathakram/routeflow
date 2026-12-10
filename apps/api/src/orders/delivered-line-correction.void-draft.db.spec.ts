/**
 * W-1726 PR1b, real Postgres, THROUGH OrdersService.updateOrderItems with a REAL InvoicesService: the runner's
 * void-and-cut. The unsent draft that shares a delivered line with a paid invoice is voided and the line is cut in ONE edit
 * transaction (`correction.voidDraftId`, the fourth argument, never a request body); `correction.dryRun` runs the same
 * transaction and rolls it back. Every refusal is 409 ORDER_INVOICES_NEED_REVIEW with a `why`, and nothing is written.
 * Harness of delivered-line-correction.projected-cut.db.spec.ts. Acme figures only.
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
import { CorrectionDryRun } from "./correction-void-draft";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

interface InvSpec {
  status: "PAID" | "DRAFT" | "VOID" | "SENT";
  qty: number;
  unitPrice?: number;
  paid?: number;
  creditApplied?: number;
  /** Extra invoice columns (sentAt, depositPercent, ...). */
  extra?: Record<string, unknown>;
}

describeDb("W-1726 PR1b: the void of an unsent draft and the line cut, one transaction", () => {
  let pool: Pool;
  let raw: PrismaClient;
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let orders: any;
  const run = randomUUID().slice(0, 8);
  const slug = assertTestTenant(
    `qa-w1726-${run}`,
    "delivered-line-correction.void-draft.db.spec.ts",
  );
  let tenantId = "";
  let adminUserId = "";
  /** The void's collaborators: a clawback probe row stands in for the commission engine's CLAWBACK adjustment. */
  const commission = { calls: 0, failOnce: false };
  const userIds: string[] = [];
  const customerIds: string[] = [];
  const productIds: string[] = [];
  const orderIds: string[] = [];
  const invoiceIds: string[] = [];
  const creditNoteIds: string[] = [];
  const returnIds: string[] = [];
  const batchIds: string[] = [];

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
  const REASON = "acme void-and-cut";
  const edit = (orderId: string, dto: any, correction?: Record<string, unknown>) =>
    tenantCtx.run(tenantId, () =>
      orders.updateOrderItems(orderId, dto, admin(), correction ? { correction } : undefined),
    );
  const cutDto = (lineId: string, qty: number) => ({
    replaceAll: false,
    items: [{ id: lineId, qty, correctDelivered: true }],
  });
  const refusal = (why: RegExp) => ({
    status: 409,
    response: expect.objectContaining({
      code: "ORDER_INVOICES_NEED_REVIEW",
      why: expect.stringMatching(why),
    }),
  });

  /** One order, one delivered line (office-delivered in full), and the invoices that bill it. */
  async function world(o: {
    qty?: number;
    invoiced?: number;
    invoices: InvSpec[];
    orderExtra?: Record<string, unknown>;
  }) {
    const qty = o.qty ?? 40;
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
    const total = (qty * 10).toFixed(2);
    const ord = await raw.order.create({
      data: {
        customerId: c.id,
        tenantId,
        status: "PARTIALLY_DELIVERED",
        subtotal: total,
        total,
        ...(o.orderExtra ?? {}),
        lineItems: {
          create: [
            {
              tenantId,
              productId: p.id,
              qty,
              deliveredQty: qty,
              invoicedQty: o.invoiced ?? qty,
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
        quantityDelivered: qty,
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
          ...(s.extra ?? {}),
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
      for (const [amount, method] of [
        [s.paid, "CASH"],
        [s.creditApplied, "CREDIT_NOTE"],
      ] as const)
        if (amount)
          await raw.invoicePayment.create({
            data: {
              tenantId,
              invoiceId: inv.id,
              amount: amount.toFixed(2),
              method,
              status: "PAID",
            } as any,
          });
    }
    return { o: ord, li, invs, customerId: c.id, productId: p.id };
  }
  /** Shape A: L1 40 (all delivered, all invoiced), I1 PAID bills 20, I2 the unsent DRAFT bills 20. */
  const shapeA = (over: Partial<Parameters<typeof world>[0]> = {}, draft: Partial<InvSpec> = {}) =>
    world({
      invoices: [
        { status: "PAID", qty: 20, paid: 200 },
        { status: "DRAFT", qty: 20, ...draft },
      ],
      ...over,
    });

  async function creditNote(
    w: { customerId: string },
    over: { invoiceId?: string; itemId?: string; amount: number },
  ) {
    const cn = await raw.creditNote.create({
      data: {
        tenantId,
        customerId: w.customerId,
        invoiceId: over.invoiceId ?? null,
        creditNoteNumber: `CN-${randomUUID().slice(0, 8)}`,
        amount: over.amount.toFixed(2),
        status: "ISSUED",
        ...(over.itemId
          ? {
              items: {
                create: [
                  { tenantId, invoiceItemId: over.itemId, qty: 2, amount: over.amount.toFixed(2) },
                ],
              },
            }
          : {}),
      } as any,
    });
    creditNoteIds.push(cn.id);
    return cn;
  }

  /** Everything the void-and-cut may not move unless the case says so. */
  const snapshot = async (orderId: string, productId: string, draftId?: string) => ({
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
    notes: await raw.creditNote.findMany({
      where: { tenantId },
      orderBy: { id: "asc" },
      select: { id: true, amount: true, amountUsed: true, status: true },
    }),
    voidedRows: await raw.auditLog.count({
      where: { tenantId, action: "invoice.voided", entityId: draftId ?? "none" },
    }),
    probeRows: await raw.auditLog.count({
      where: { tenantId, action: "w1726.clawback-probe", entityId: draftId ?? "none" },
    }),
    revisions: await raw.orderRevision.count({ where: { orderId } }),
  });
  const lineOf = (id: string) => raw.orderItem.findUniqueOrThrow({ where: { id } });
  const invoiceOf = (id: string) => raw.invoice.findUniqueOrThrow({ where: { id } });
  const log = (label: string, v: unknown) =>
    // eslint-disable-next-line no-console
    console.log(`W-1726 PR1b observed ${label}: ${JSON.stringify(v)}`);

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
      creditNotes: {
        settleOrderCreditsInTx: async () => ({ applied: 0, unapplied: 0 }),
        releaseInvoiceCreditsInTx: async () => [],
      },
      authority: { can: async () => false },
      ledger: anyMethod,
      gateway: anyMethod,
      commissionEngine: {
        // the void's clawback: one probe row in the void's own transaction, so a rollback takes it back too
        syncInvoiceCommissionSafe: async (invoiceId: string, tx: any) => {
          commission.calls += 1;
          await tx.auditLog.create({
            data: {
              tenantId,
              action: "w1726.clawback-probe",
              entityType: "invoice",
              entityId: invoiceId,
            },
          });
          if (commission.failOnce) {
            commission.failOnce = false;
            throw Object.assign(new Error("forced serialization failure"), { code: "40001" });
          }
        },
      },
      logger: new Logger("w1726-invoices"),
    });
    orders = Object.assign(Object.create(OrdersService.prototype), {
      prisma,
      gateway: { emitOrderStatusChanged: jest.fn(), emitOrderCreated: jest.fn() },
      systemConfig,
      featureConfig: { getEffectiveMode: async () => "off" },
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
    commission.failOnce = false;
  });

  afterAll(async () => {
    await raw.regulatedFiling.deleteMany({ where: { tenantId } });
    await raw.regulatedSalesLedger.deleteMany({ where: { tenantId } });
    await raw.trackedCategory.deleteMany({ where: { tenantId } });
    await raw.auditLog.deleteMany({ where: { tenantId } });
    await raw.deliveryMutation.deleteMany({ where: { orderId: { in: orderIds } } });
    await raw.return.deleteMany({ where: { id: { in: returnIds } } });
    await raw.orderCreditNote.deleteMany({ where: { orderId: { in: orderIds } } });
    await raw.creditNote.deleteMany({ where: { id: { in: creditNoteIds } } });
    await raw.invoicePayment.deleteMany({ where: { invoiceId: { in: invoiceIds } } });
    await raw.invoiceItem.deleteMany({ where: { invoiceId: { in: invoiceIds } } });
    await raw.invoice.deleteMany({ where: { id: { in: invoiceIds } } });
    await raw.deliveryBatch.deleteMany({ where: { id: { in: batchIds } } });
    await raw.emailDelivery.deleteMany({ where: { tenantId } });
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

  it("shape A in one call: the draft is VOID and the line is 20 after the call returns; the paid invoice is untouched", async () => {
    const w = await shapeA();
    const before = await snapshot(w.o.id, w.productId, w.invs[1].id);
    await edit(w.o.id, cutDto(w.li.id, 20), { voidDraftId: w.invs[1].id, reason: REASON });
    expect((await invoiceOf(w.invs[1].id)).status).toBe("VOID"); // wrong value today: DRAFT (409 before the void)
    const l = await lineOf(w.li.id);
    expect(Number(l.qty)).toBe(20);
    const i1 = await invoiceOf(w.invs[0].id);
    expect(Number(i1.total)).toBe(200);
    expect(i1.status).toBe("PAID");
    const after = await snapshot(w.o.id, w.productId, w.invs[1].id);
    expect(after.payments).toEqual(before.payments);
    expect(after.voidedRows).toBe(1);
    expect(after.probeRows).toBe(before.probeRows + 1);
    log("shape A", {
      qty: Number(l.qty),
      deliveredQty: Number(l.deliveredQty),
      invoicedQty: Number(l.invoicedQty),
      stock: after.stock,
      stockWas: before.stock,
      movements: after.movements - before.movements,
      revisions: after.revisions - before.revisions,
    });
  }, 60_000);

  it("I1 priced 0.50 a box under the order: 409 by R1, the draft stays DRAFT, invoicedQty stays 40, no invoice.voided row", async () => {
    const w = await world({
      invoices: [
        { status: "PAID", qty: 20, unitPrice: 9.5, paid: 190 },
        { status: "DRAFT", qty: 20 },
      ],
    });
    const before = await snapshot(w.o.id, w.productId, w.invs[1].id);
    await expect(
      edit(w.o.id, cutDto(w.li.id, 20), { voidDraftId: w.invs[1].id, reason: REASON }),
    ).rejects.toMatchObject(refusal(/./));
    expect((await invoiceOf(w.invs[1].id)).status).toBe("DRAFT");
    expect(Number((await lineOf(w.li.id)).invoicedQty)).toBe(40);
    expect(await snapshot(w.o.id, w.productId, w.invs[1].id)).toEqual(before);
    expect(before.voidedRows).toBe(0);
  }, 60_000);

  it("voidDraftId with toQty = qty: 409 not-restated, the draft stays DRAFT", async () => {
    const w = await shapeA();
    const before = await snapshot(w.o.id, w.productId, w.invs[1].id);
    await expect(
      edit(w.o.id, cutDto(w.li.id, 40), { voidDraftId: w.invs[1].id, reason: REASON }),
    ).rejects.toMatchObject(refusal(/restate/));
    expect((await invoiceOf(w.invs[1].id)).status).toBe("DRAFT");
    expect(await snapshot(w.o.id, w.productId, w.invs[1].id)).toEqual(before);
  }, 60_000);

  it("dryRun: throws CorrectionDryRun with the draft VOID read on the tx and a stock key; afterwards the draft is DRAFT and every count is unchanged", async () => {
    const w = await shapeA();
    const before = await snapshot(w.o.id, w.productId, w.invs[1].id);
    const err: any = await edit(w.o.id, cutDto(w.li.id, 20), {
      voidDraftId: w.invs[1].id,
      reason: REASON,
      dryRun: true,
      read: (tx: any) =>
        tx.invoice.findUnique({ where: { id: w.invs[1].id }, select: { status: true } }),
    }).catch((e: unknown) => e);
    log("dry run", err instanceof CorrectionDryRun ? err.figures : (err?.response ?? String(err)));
    expect(err).toBeInstanceOf(CorrectionDryRun); // wrong value today: no CorrectionDryRun
    expect(err.figures.read).toEqual({ status: "VOID" });
    expect(err.figures).toHaveProperty("stock");
    expect(await snapshot(w.o.id, w.productId, w.invs[1].id)).toEqual(before);
    expect((await invoiceOf(w.invs[1].id)).status).toBe("DRAFT");
  }, 60_000);

  describe("refuses under the lock, nothing voided", () => {
    /** Runs the void-and-cut on a world, expects the refusal, and checks the draft, the paid invoice and the notes. */
    async function refused(w: Awaited<ReturnType<typeof world>>, why: RegExp, draftIdx = 1) {
      const before = await snapshot(w.o.id, w.productId, w.invs[draftIdx]?.id);
      await expect(
        edit(w.o.id, cutDto(w.li.id, 20), { voidDraftId: w.invs[draftIdx].id, reason: REASON }),
      ).rejects.toMatchObject(refusal(why));
      const after = await snapshot(w.o.id, w.productId, w.invs[draftIdx]?.id);
      expect(after).toEqual(before);
      expect(after.notes.map((n) => n.amountUsed)).toEqual(before.notes.map((n) => n.amountUsed));
      expect(after.voidedRows).toBe(0);
    }

    it("a draft that is no longer a draft (status SENT)", async () => {
      await refused(await shapeA({}, { status: "SENT" }), /not a draft/);
    }, 60_000);
    it("a draft with sentAt set", async () => {
      await refused(await shapeA({}, { extra: { sentAt: new Date() } }), /was sent/);
    }, 60_000);
    it("a draft with an email delivery row", async () => {
      const w = await shapeA();
      await raw.emailDelivery.create({
        data: {
          tenantId,
          kind: "INVOICE_SENT",
          toAddress: "buyer@example.test",
          entityType: "Invoice",
          entityId: w.invs[1].id,
        } as any,
      });
      await refused(w, /email/);
    }, 60_000);
    it("a draft with a payment row (any status)", async () => {
      const w = await shapeA();
      await raw.invoicePayment.create({
        data: {
          tenantId,
          invoiceId: w.invs[1].id,
          amount: "5.00",
          method: "CASH",
          status: "DRAFT",
        } as any,
      });
      await refused(w, /payment/);
    }, 60_000);
    it("a draft that sourced a live credit note", async () => {
      const w = await shapeA();
      await creditNote(w, { invoiceId: w.invs[1].id, itemId: w.invs[1].itemId, amount: 20 });
      await refused(w, /credit note was issued from/);
    }, 60_000);
    it("a draft in a delivery batch", async () => {
      const w = await shapeA();
      const b = await raw.deliveryBatch.create({ data: { customerId: w.customerId, tenantId } });
      batchIds.push(b.id);
      await raw.invoice.update({ where: { id: w.invs[1].id }, data: { deliveryBatchId: b.id } });
      await refused(w, /batch or deposit/);
    }, 60_000);
    it("a draft with a deposit", async () => {
      await refused(await shapeA({}, { extra: { depositPercent: "25.00" } }), /batch or deposit/);
    }, 60_000);
    it("a counter sale (till or walk-in invoice)", async () => {
      await refused(await shapeA({ orderExtra: { counterSale: true } }), /counter sale/);
    }, 60_000);
    it("a draft that bills a line other than the one cut (the decider refuses it before the lock; the in-lock link check is the second line)", async () => {
      const w = await shapeA();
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
      await raw.invoiceItem.create({
        data: {
          tenantId,
          invoiceId: w.invs[1].id,
          orderItemId: extra.id,
          productId: w.productId,
          description: "cola",
          qty: 5,
          unitPrice: "10.00",
          subtotal: "50.00",
        },
      });
      const before = await snapshot(w.o.id, w.productId, w.invs[1].id);
      await expect(
        edit(w.o.id, cutDto(w.li.id, 20), { voidDraftId: w.invs[1].id, reason: REASON }),
      ).rejects.toMatchObject({ status: 409 });
      expect(await snapshot(w.o.id, w.productId, w.invs[1].id)).toEqual(before);
      expect((await invoiceOf(w.invs[1].id)).status).toBe("DRAFT");
    }, 60_000);
    it("an order with no other live invoice", async () => {
      const w = await world({
        invoices: [
          { status: "VOID", qty: 20 },
          { status: "DRAFT", qty: 20 },
        ],
      });
      await refused(w, /exactly one other/);
    }, 60_000);
    it("an order with two other live invoices", async () => {
      const w = await world({
        invoices: [
          { status: "PAID", qty: 10, paid: 100 },
          { status: "PAID", qty: 10, paid: 100 },
          { status: "DRAFT", qty: 20 },
        ],
      });
      await refused(w, /exactly one other/, 2);
    }, 60_000);
    it("a draft that is another order's invoice", async () => {
      const w = await shapeA();
      const other = await shapeA();
      const before = await snapshot(w.o.id, w.productId, other.invs[1].id);
      await expect(
        edit(w.o.id, cutDto(w.li.id, 20), { voidDraftId: other.invs[1].id, reason: REASON }),
      ).rejects.toMatchObject(refusal(/not an invoice of this order/));
      expect(await snapshot(w.o.id, w.productId, other.invs[1].id)).toEqual(before);
      expect((await invoiceOf(other.invs[1].id)).status).toBe("DRAFT");
    }, 60_000);
    it("A1: an order credit note on the order", async () => {
      const w = await shapeA();
      const cn = await creditNote(w, { amount: 10 });
      await raw.orderCreditNote.create({
        data: { tenantId, orderId: w.o.id, creditNoteId: cn.id, amount: "10.00" },
      });
      await refused(w, /credit note on the order/);
    }, 60_000);
    it("A1: a CREDIT_NOTE payment on the live paid invoice", async () => {
      const w = await world({
        invoices: [
          { status: "PAID", qty: 20, paid: 150, creditApplied: 50 },
          { status: "DRAFT", qty: 20 },
        ],
      });
      await refused(w, /credit or advance payment/);
    }, 60_000);
    it("a recorded cash refund on the order (the decider refuses it before the lock; the in-lock cash guard is the second line)", async () => {
      const w = await shapeA();
      const r = await raw.return.create({
        data: {
          tenantId,
          orderId: w.o.id,
          customerId: w.customerId,
          reason: "DAMAGED",
          status: "REFUNDED",
          kind: "STANDARD",
          refundMethod: "EXTERNAL_REFUND",
          refundedAt: new Date(),
        } as any,
      });
      returnIds.push(r.id);
      const before = await snapshot(w.o.id, w.productId, w.invs[1].id);
      await expect(
        edit(w.o.id, cutDto(w.li.id, 20), { voidDraftId: w.invs[1].id, reason: REASON }),
      ).rejects.toMatchObject({ status: 409 });
      expect(await snapshot(w.o.id, w.productId, w.invs[1].id)).toEqual(before);
      expect((await invoiceOf(w.invs[1].id)).status).toBe("DRAFT");
    }, 60_000);
  });

  it("40001 on attempt 1: the retry leaves one invoice.voided row and one clawback", async () => {
    const w = await shapeA();
    commission.failOnce = true;
    const calls = commission.calls;
    const probes = (await snapshot(w.o.id, w.productId, w.invs[1].id)).probeRows;
    await edit(w.o.id, cutDto(w.li.id, 20), { voidDraftId: w.invs[1].id, reason: REASON });
    const after = await snapshot(w.o.id, w.productId, w.invs[1].id);
    log("40001 retry", {
      clawbackCalls: commission.calls - calls,
      probes: after.probeRows - probes,
    });
    expect(after.voidedRows).toBe(1); // wrong value today: 0 (the correction is ignored)
    expect(after.probeRows - probes).toBe(1);
    expect((await invoiceOf(w.invs[1].id)).status).toBe("VOID");
    expect(Number((await lineOf(w.li.id)).qty)).toBe(20);
  }, 60_000);

  it("filed period: a locked regulated month is 409 FILED_PERIOD_LOCKED and the draft stays DRAFT", async () => {
    const w = await shapeA();
    const cat = await raw.trackedCategory.create({
      data: { tenantId, name: `Acme Tobacco ${run}` },
    });
    await raw.regulatedSalesLedger.create({
      data: {
        tenantId,
        trackedCategoryId: cat.id,
        entryType: "SALE",
        orderId: w.o.id,
        orderItemId: w.li.id,
        qty: "40",
        netSales: "400.00",
        soldAt: new Date(Date.UTC(2026, 0, 15)),
        periodBucket: "2026-01",
      } as any,
    });
    await raw.regulatedFiling.create({
      data: {
        tenantId,
        trackedCategoryId: cat.id,
        reportTemplate: "GENERIC",
        cadence: "MONTHLY",
        periodKey: "2026-01",
        periodStart: new Date(Date.UTC(2026, 0, 1)),
        periodEnd: new Date(Date.UTC(2026, 1, 1)),
        status: "LOCKED",
        rows: [],
        lockedAt: new Date(),
        lockReason: "test",
      } as any,
    });
    const before = await snapshot(w.o.id, w.productId, w.invs[1].id);
    await expect(
      edit(w.o.id, cutDto(w.li.id, 20), { voidDraftId: w.invs[1].id, reason: REASON }),
    ).rejects.toMatchObject({
      status: 409,
      response: expect.objectContaining({ code: "FILED_PERIOD_LOCKED" }),
    });
    expect((await invoiceOf(w.invs[1].id)).status).toBe("DRAFT");
    expect(await snapshot(w.o.id, w.productId, w.invs[1].id)).toEqual(before);
    await raw.regulatedFiling.deleteMany({ where: { tenantId } });
    await raw.regulatedSalesLedger.deleteMany({ where: { tenantId } });
  }, 60_000);

  it("W-1895 (observe only): a cut on an issued UNPAID invoice priced above the order; report what the invoice total becomes", async () => {
    const w = await world({
      invoices: [
        { status: "SENT", qty: 20, unitPrice: 12, extra: { sentAt: new Date() } },
        { status: "DRAFT", qty: 20 },
      ],
    });
    const err: any = await edit(w.o.id, cutDto(w.li.id, 20), {
      voidDraftId: w.invs[1].id,
      reason: REASON,
    }).then(
      () => null,
      (e: any) => e,
    );
    const i1 = await invoiceOf(w.invs[0].id);
    log("W-1895 unpaid priced above the order", {
      refused: err ? { status: err.status, response: err.response } : null,
      i1Total: Number(i1.total),
      i1Status: i1.status,
      draft: (await invoiceOf(w.invs[1].id)).status,
      lineQty: Number((await lineOf(w.li.id)).qty),
    });
  }, 60_000);
});
