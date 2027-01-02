/**
 * W-1900, real Postgres, THROUGH OrdersService.updateOrderItems with a REAL InvoicesService: an admin cuts a delivered line
 * under an invoice that is already paid. The excess of ONE PAID row becomes one sourced customer credit; every hold keeps
 * today's 409 with its `heldBy` and writes nothing. Harness of delivered-line-correction.projected-cut.db.spec.ts.
 * Acme figures only: the PAID invoice bills 10 x 10.00 = 100.00; the cut takes the line from 20 to 8 (total 80.00, excess 20.00).
 *
 * Collected only by jest.db.config.js. SAFETY: one throwaway `qa-w1900-<run>` tenant approved by `assertTestTenant`.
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
import { OrdersService } from "../orders/orders.service";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { InvoicesService } from "./invoices.service";
import { CreditNotesService } from "../credit-notes/credit-notes.service";
import { readAuditHistory } from "../audit/audit-history-query";
import { PAYMENTS_CHANGED } from "@routeflow/types";
import { EXCESS_HOLD_SENTENCES } from "../orders/delivered-line-copy";
import { readLoweredAfterPayment } from "./lowered-after-payment";
import {
  accruedCommission,
  collectionRatio,
  commissionBase,
  payableCommission,
} from "../sales-agents/commission-math";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

interface Pay {
  method?: "CASH" | "CHECK" | "ADVANCE";
  status: "PAID" | "PENDING";
  amount: number;
  paidAt?: Date;
}

describeDb("W-1900: a cut under a paid invoice keeps the excess as customer credit", () => {
  let pool: Pool;
  let raw: PrismaClient;
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let orders: any;
  const run = randomUUID().slice(0, 8);
  const slug = assertTestTenant(`qa-w1900-${run}`, "excess-to-credit.db.spec.ts");
  let tenantId = "";
  let adminUserId = "";
  const userIds: string[] = [];
  const customerIds: string[] = [];
  const productIds: string[] = [];
  const orderIds: string[] = [];
  const invoiceIds: string[] = [];
  const creditNoteIds: string[] = [];
  const PAID_AT = new Date("2026-10-05T10:00:00Z");
  let invoiceLedOn = false;
  const commissionSync = jest.fn().mockResolvedValue(undefined);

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
  const cutDto = (lineId: string, qty: number) => ({
    replaceAll: false,
    items: [{ id: lineId, qty, correctDelivered: true }],
  });

  /** One order, one delivered line (20, office-delivered), a PAID invoice billing 10 (100.00) and a VOID one billing the rest. */
  async function world(o: {
    payments: Pay[];
    walkIn?: boolean;
    counterSale?: boolean;
    invoiceTotalPaid?: boolean;
    /** W-2591: a delivered 0.00 line beside the paid one, so the paid line can be taken off whole. */
    freeLine?: boolean;
  }) {
    const n = customerIds.length;
    const held = o.freeLine ? 10 : 20; // the free-line order is billed whole, so its paid line can be taken off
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
      data: {
        userId: u.id,
        businessName: "Acme Retail",
        contactName: "Tester",
        tenantId,
        ...(o.walkIn ? { isWalkIn: true } : {}),
      } as any,
    });
    customerIds.push(c.id);
    const p = await raw.product.create({
      data: {
        name: `w1900 cola ${run} #${productIds.length + 1}`,
        unit: "ea",
        pricePerUnit: "10.00",
        currentStock: "90",
        tenantId,
      },
    });
    productIds.push(p.id);
    const ord = await raw.order.create({
      data: {
        customerId: c.id,
        tenantId,
        status: "PARTIALLY_DELIVERED",
        subtotal: (held * 10).toFixed(2),
        total: (held * 10).toFixed(2),
        ...(o.counterSale ? { counterSale: true } : {}),
        lineItems: {
          create: [
            {
              tenantId,
              productId: p.id,
              qty: held,
              deliveredQty: held,
              invoicedQty: 10,
              unitPrice: "10.00",
              subtotal: (held * 10).toFixed(2),
            },
            ...(o.freeLine
              ? [
                  {
                    tenantId,
                    productId: p.id,
                    qty: 1,
                    deliveredQty: 1,
                    invoicedQty: 1,
                    unitPrice: "0.00",
                    subtotal: "0.00",
                  },
                ]
              : []),
          ],
        },
      } as any,
      include: { lineItems: { orderBy: { qty: "desc" } } },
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
        quantityDelivered: held,
        note: "OFFICE_MARKED",
        tenantId,
      },
    });
    const invs: string[] = [];
    for (const [status, qty] of [
      ["PAID", 10],
      ["VOID", 10],
    ] as const) {
      const t = (qty * 10).toFixed(2);
      const inv = await raw.invoice.create({
        data: {
          tenantId,
          customerId: c.id,
          orderId: ord.id,
          invoiceNumber: `INV-${randomUUID().slice(0, 8)}`,
          status,
          subtotal: t,
          total: t,
          items: {
            create: [
              {
                tenantId,
                orderItemId: li.id,
                productId: p.id,
                description: "cola",
                qty,
                unitPrice: "10.00",
                subtotal: t,
              },
              ...(o.freeLine && status === "PAID"
                ? [
                    {
                      tenantId,
                      orderItemId: ord.lineItems[1].id,
                      productId: p.id,
                      description: "sample",
                      qty: 1,
                      unitPrice: "0.00",
                      subtotal: "0.00",
                    },
                  ]
                : []),
            ],
          } as any,
        },
      });
      invoiceIds.push(inv.id);
      invs.push(inv.id);
    }
    const rows: any[] = [];
    for (const [i, pay] of o.payments.entries()) {
      // W-2591: a use of the customer's own older credit (an advance no invoice made), spent whole here
      const from =
        pay.method === "ADVANCE"
          ? await raw.advancePayment.create({
              data: {
                tenantId,
                customerId: c.id,
                amount: pay.amount.toFixed(2),
                balance: "0.00",
                method: "CASH",
                receivedAt: PAID_AT,
              },
            })
          : null;
      rows.push(
        await raw.invoicePayment.create({
          data: {
            tenantId,
            invoiceId: invs[0],
            amount: pay.amount.toFixed(2),
            method: pay.method ?? "CASH",
            status: pay.status,
            paidAt: pay.paidAt ?? new Date(PAID_AT.getTime() - i * 60_000),
            ...(pay.method === "CHECK" ? { reference: `${1000 + i}` } : {}),
            ...(from ? { advancePaymentId: from.id } : {}),
          } as any,
        }),
      );
    }
    return { o: ord, li, invoiceId: invs[0], customerId: c.id, productId: p.id, rows };
  }

  const snapshot = async (orderId: string) => ({
    order: await raw.order.findUniqueOrThrow({
      where: { id: orderId },
      select: { subtotal: true, total: true, status: true },
    }),
    lines: await raw.orderItem.findMany({ where: { orderId }, orderBy: { id: "asc" } }),
    invoices: await raw.invoice.findMany({ where: { orderId }, orderBy: { id: "asc" } }),
    payments: await raw.invoicePayment.findMany({
      where: { invoice: { orderId } },
      orderBy: { id: "asc" },
    }),
    advances: await raw.advancePayment.count({ where: { tenantId } }),
    audits: await raw.auditLog.count({ where: { tenantId } }),
  });
  const advancesOf = (customerId: string) =>
    raw.advancePayment.findMany({ where: { customerId }, orderBy: { createdAt: "asc" } });
  const invoiceOf = (id: string) => raw.invoice.findUniqueOrThrow({ where: { id } });
  const refusal = (heldBy: string) => ({
    status: 409,
    response: expect.objectContaining({
      code: "ORDER_EDIT_WOULD_OVERPAY",
      heldBy,
      message: EXCESS_HOLD_SENTENCES[heldBy as keyof typeof EXCESS_HOLD_SENTENCES],
    }),
  });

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
    // W-2591: the real settle, so applied credit really goes back
    const creditNotes = new CreditNotesService(
      prisma,
      anyMethod as any,
      anyMethod as any,
      { syncInvoiceCommissionSafe: commissionSync } as any,
      anyMethod as any,
    );
    const invoices: any = Object.assign(Object.create(InvoicesService.prototype), {
      prisma,
      creditNotes,
      authority: { can: async () => false },
      ledger: anyMethod,
      gateway: anyMethod,
      commissionEngine: { syncInvoiceCommissionSafe: commissionSync },
      logger: new Logger("w1900-invoices"),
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
      creditNotes,
      commissionEngine: {
        syncInvoiceCommissionSafe: commissionSync,
        removeInvoiceCommission: jest.fn(),
      },
      ledger: anyMethod,
      notifications: {
        sendToCustomer: jest.fn().mockResolvedValue(undefined),
        sendToUser: jest.fn().mockResolvedValue(1),
      },
      messaging: { notifyEvent: jest.fn().mockResolvedValue(undefined) },
      oversellReader: { read: async () => false },
    });
    tenantId = (await raw.tenant.create({ data: { slug, name: `w1900 ${slug}` } })).id;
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

  it("a staff correction of a PAID 100.00 invoice to 80.00 ends PAID with one sourced advance", async () => {
    const w = await world({ payments: [{ status: "PAID", amount: 100 }] });
    const res: any = await edit(w.o.id, cutDto(w.li.id, 8)); // wrong value on master: 409 ORDER_EDIT_WOULD_OVERPAY {paid 100, projectedTotal 80, excess 20}
    const inv = await invoiceOf(w.invoiceId);
    expect(inv.status).toBe("PAID");
    expect(Number(inv.total)).toBe(80);
    const [row] = await raw.invoicePayment.findMany({ where: { invoiceId: w.invoiceId } });
    expect(Number(row.amount)).toBe(80);
    expect(row.status).toBe("PAID");
    const advances = await advancesOf(w.customerId);
    expect(advances).toHaveLength(1);
    expect(advances[0]).toMatchObject({
      sourcePaymentId: w.rows[0].id,
      recordedVia: "STAFF",
      recordedById: adminUserId,
      method: "CASH",
    });
    expect([Number(advances[0].amount), Number(advances[0].balance)]).toEqual([20, 20]);
    expect(advances[0].receivedAt).toEqual(w.rows[0].paidAt); // the money arrived then
    expect(res?.invoicesRestated?.[0]).toMatchObject({
      invoiceId: w.invoiceId,
      totalBefore: 100,
      totalAfter: 80,
      toStatus: "PAID",
      creditCreated: 20,
    });
    const edited = await raw.auditLog.findMany({
      where: { tenantId, action: "payment.edited", entityId: row.id },
    });
    expect(edited).toHaveLength(1);
    expect(JSON.stringify(edited[0])).toContain("100");
    expect(
      await raw.auditLog.count({
        where: { tenantId, action: "customer-credit.created", entityId: advances[0].id },
      }),
    ).toBe(1);
  }, 60_000);

  it("W-2590: the lowered-after-payment line reads what that real paid edit wrote, and its cash back", async () => {
    const w = await world({ payments: [{ status: "PAID", amount: 100 }] });
    await edit(w.o.id, cutDto(w.li.id, 8));
    const [advance] = await advancesOf(w.customerId);
    const refund = await raw.customerRefund.create({
      data: {
        tenantId,
        customerId: w.customerId,
        sourceKind: "ADVANCE",
        advancePaymentId: advance.id,
        amount: "15.00",
        tender: "CASH",
        status: "PAID",
        reason: "acme",
        requestedById: adminUserId,
        requestedAt: new Date(),
        refundedAt: new Date(),
      } as any,
    });
    const got = await tenantCtx.run(tenantId, () => readLoweredAfterPayment(prisma));
    await raw.customerRefund.delete({ where: { id: refund.id } });
    expect(got.invoices.find((i) => i.invoiceId === w.invoiceId)).toMatchObject({
      customerName: "Acme Retail",
      totalBefore: 100,
      totalAfter: 80,
      lowered: 20,
      paidBack: 15,
      by: [{ byName: `a-${run}`, byUserId: adminUserId, bySupport: false }],
    });
  }, 60_000);

  it("PAID 50.00 CASH + PENDING check 50.00 on 100.00, cut to 80.00: the cash row gives the 20.00; the check is untouched", async () => {
    const w = await world({
      payments: [
        { status: "PAID", amount: 50 },
        { method: "CHECK", status: "PENDING", amount: 50 },
      ],
    });
    await edit(w.o.id, cutDto(w.li.id, 8)); // wrong value on master: 409 excess 20.00
    const rows = await raw.invoicePayment.findMany({
      where: { invoiceId: w.invoiceId },
      orderBy: { amount: "asc" },
    });
    expect(rows.map((r) => [r.method, r.status, Number(r.amount)])).toEqual([
      ["CASH", "PAID", 30],
      ["CHECK", "PENDING", 50],
    ]);
    const advances = await advancesOf(w.customerId);
    expect(advances).toHaveLength(1);
    expect(advances[0].sourcePaymentId).toBe(rows[0].id);
    expect(Number(advances[0].amount)).toBe(20);
    expect((await invoiceOf(w.invoiceId)).status).toBe("PARTIAL"); // confirmed 30.00 of 80.00; if the check bounces it owes 50.00, credit stays 20.00
  }, 60_000);

  it("an invoice paid only by a PENDING check 100.00, cut to 80.00: 409 heldBy UNCONFIRMED, 0 rows changed", async () => {
    const w = await world({ payments: [{ method: "CHECK", status: "PENDING", amount: 100 }] });
    const before = await snapshot(w.o.id);
    await expect(edit(w.o.id, cutDto(w.li.id, 8))).rejects.toMatchObject(refusal("UNCONFIRMED")); // wrong value on master: 409 with no heldBy
    expect(await snapshot(w.o.id)).toEqual(before);
  }, 60_000);

  describe("each hold keeps the 409 and says why", () => {
    it("CREDIT_ON_ORDER: a live credit memo on the line keeps the refusal", async () => {
      const w = await world({ payments: [{ status: "PAID", amount: 100 }] });
      const item = await raw.invoiceItem.findFirstOrThrow({ where: { invoiceId: w.invoiceId } });
      const cn = await raw.creditNote.create({
        data: {
          tenantId,
          customerId: w.customerId,
          invoiceId: w.invoiceId,
          creditNoteNumber: `CN-${randomUUID().slice(0, 8)}`,
          amount: "10.00",
          status: "ISSUED",
          items: { create: [{ tenantId, invoiceItemId: item.id, qty: 1, amount: "10.00" }] },
        } as any,
      });
      creditNoteIds.push(cn.id);
      const before = await snapshot(w.o.id);
      const err: any = await edit(w.o.id, cutDto(w.li.id, 8)).catch((e) => e);
      expect(err.status).toBe(409);
      expect(["CREDIT_ON_ORDER", undefined]).toContain(err.response?.heldBy); // a credit memo may refuse earlier (B1595 floor / SPLIT_BILL); never a move
      expect(await snapshot(w.o.id)).toEqual(before);
    }, 60_000);

    it("WALK_IN: a walk-in customer keeps the refusal (the paid-sale guard answers first; H3 is the second line)", async () => {
      const w = await world({ payments: [{ status: "PAID", amount: 100 }], walkIn: true });
      const before = await snapshot(w.o.id);
      const err: any = await edit(w.o.id, cutDto(w.li.id, 8)).catch((e) => e);
      expect(err.status).toBe(409);
      expect(["WALK_IN_SALE_PAID", "ORDER_EDIT_WOULD_OVERPAY"]).toContain(err.response.code);
      expect(await snapshot(w.o.id)).toEqual(before);
    }, 60_000);

    it("PAYMENT_ON_RUN_OR_TILL: a till tender row keeps the refusal", async () => {
      const w = await world({ payments: [{ status: "PAID", amount: 100 }], counterSale: true });
      const before = await snapshot(w.o.id);
      await expect(edit(w.o.id, cutDto(w.li.id, 8))).rejects.toMatchObject(
        refusal("PAYMENT_ON_RUN_OR_TILL"),
      );
      expect(await snapshot(w.o.id)).toEqual(before);
    }, 60_000);
  });

  it("a second cut is not blocked: 80.00 to 60.00 lowers the row again and writes a second advance 20.00", async () => {
    const w = await world({ payments: [{ status: "PAID", amount: 100 }] });
    await edit(w.o.id, cutDto(w.li.id, 8));
    await edit(w.o.id, cutDto(w.li.id, 6));
    const [row] = await raw.invoicePayment.findMany({ where: { invoiceId: w.invoiceId } });
    expect(Number(row.amount)).toBe(60);
    const advances = await advancesOf(w.customerId);
    expect(advances.map((a) => Number(a.amount))).toEqual([20, 20]);
    expect(new Set(advances.map((a) => a.sourcePaymentId))).toEqual(new Set([row.id]));
    expect((await invoiceOf(w.invoiceId)).status).toBe("PAID");
  }, 60_000);

  it("a cut that leaves the invoice PARTIAL clears paidAt (PAID 50.00 CASH + PENDING check 50.00, cut to 80.00)", async () => {
    const w = await world({
      payments: [
        { status: "PAID", amount: 50 },
        { method: "CHECK", status: "PENDING", amount: 50 },
      ],
    });
    await raw.invoice.update({ where: { id: w.invoiceId }, data: { paidAt: PAID_AT } });
    await edit(w.o.id, cutDto(w.li.id, 8));
    const inv = await invoiceOf(w.invoiceId);
    expect(inv.status).toBe("PARTIAL");
    expect(inv.paidAt).toBeNull(); // wrong value before the fix: still the old paidAt
  }, 60_000);

  it("a staff amount edit of the cut row stays locked (KEPT_CREDIT_AMOUNT_LOCKED) while a second cut is not", async () => {
    const w = await world({ payments: [{ status: "PAID", amount: 100 }] });
    await edit(w.o.id, cutDto(w.li.id, 8));
    const [row] = await raw.invoicePayment.findMany({ where: { invoiceId: w.invoiceId } });
    await expect(
      tenantCtx.run(tenantId, () =>
        (orders.invoicesService as InvoicesService).updatePayment(
          w.invoiceId,
          row.id,
          { amount: 70 } as any,
          { user: admin() } as any,
        ),
      ),
    ).rejects.toMatchObject({ status: 409, response: { code: "KEPT_CREDIT_AMOUNT_LOCKED" } });
    expect(
      Number((await raw.invoicePayment.findUniqueOrThrow({ where: { id: row.id } })).amount),
    ).toBe(80);
  }, 60_000);

  it("commission: the cut lowers the base to 80.00 and the collection ratio stays 1, so nothing is under-released", async () => {
    const w = await world({ payments: [{ status: "PAID", amount: 100 }] });
    const figures = async () => {
      const inv = await invoiceOf(w.invoiceId);
      const rows = await raw.invoicePayment.findMany({ where: { invoiceId: w.invoiceId } });
      const state = {
        subtotal: Number(inv.subtotal),
        discount: Number(inv.discount ?? 0),
        total: Number(inv.total),
        cashCollected: rows
          .filter((r) => r.status === "PAID")
          .reduce((t, r) => t + Number(r.amount), 0),
        creditApplied: 0,
        nsfFees: 0,
      };
      const base = commissionBase(state);
      const accrued = accruedCommission(base, 10);
      return {
        base,
        ratio: collectionRatio(state),
        payable: payableCommission(accrued, collectionRatio(state)),
        accrued,
      };
    };
    const before = await figures();
    commissionSync.mockClear();
    await edit(w.o.id, cutDto(w.li.id, 8));
    const after = await figures();
    expect([before.base, after.base]).toEqual([100, 80]);
    expect([before.ratio, after.ratio]).toEqual([1, 1]);
    expect(after.payable).toBe(after.accrued); // payable equals accrued before and after: the lowered row still covers the whole new total
    expect(after.payable).toBe(8);
    expect(commissionSync.mock.calls.some((c) => c[0] === w.invoiceId)).toBe(true); // the engine re-syncs the invoice (its CLAWBACK is the engine's own)
  }, 60_000);

  it("a collected move whose row changed after the judge refuses the edit (the re-read, L-426), 0 rows changed", async () => {
    const w = await world({ payments: [{ status: "PAID", amount: 100 }] });
    const invoices: any = orders.invoicesService;
    const original = invoices.resyncOrderInvoicesForEdit.bind(invoices);
    const spy = jest
      .spyOn(invoices, "resyncOrderInvoicesForEdit")
      .mockImplementation(async (...args: any[]) => {
        const rebuilt = await original(...args);
        await args[2].invoicePayment.update({
          where: { id: w.rows[0].id },
          data: { amount: "90.00" },
        }); // the money moved under the edit
        return rebuilt;
      });
    const before = await snapshot(w.o.id);
    try {
      await expect(edit(w.o.id, cutDto(w.li.id, 8))).rejects.toMatchObject({
        status: 409,
        response: { code: "ORDER_INVOICES_NEED_REVIEW" },
      });
    } finally {
      spy.mockRestore();
    }
    expect(await snapshot(w.o.id)).toEqual(before);
  }, 60_000);

  describe("W-2591: any payment can give, and a raise takes this invoice's own credit back", () => {
    const rowsOf = async (invoiceId: string) =>
      (
        await raw.invoicePayment.findMany({
          where: { invoiceId },
          orderBy: [{ paidAt: "desc" }, { id: "desc" }],
        })
      ).map((r) => [r.method, r.status, Number(r.amount)]);
    const creditsOf = async (customerId: string) =>
      (await advancesOf(customerId)).map((a) => [Number(a.amount), Number(a.balance)]);
    const dueOf = async (invoiceId: string) => {
      const inv = await raw.invoice.findUniqueOrThrow({
        where: { id: invoiceId },
        include: { payments: true },
      });
      const paid = inv.payments
        .filter((p) => p.status === "PAID")
        .reduce((t, p) => t + Number(p.amount), 0);
      return Math.round((Number(inv.total) - paid) * 100) / 100;
    };
    const otherCredit = (customerId: string, amount: number) =>
      raw.advancePayment.create({
        data: { tenantId, customerId, amount, balance: amount, method: "CASH" },
      });
    const bounce = (invoiceId: string, paymentId: string) =>
      tenantCtx.run(tenantId, () =>
        orders.invoicesService.setCheckStatus(
          invoiceId,
          paymentId,
          { status: "BOUNCED", nsfFeeAmount: 0 },
          admin(),
        ),
      );

    it("paid 60.00 and 40.00, cut to 30.00: newest first, one sourced credit per payment, 70.00 in all", async () => {
      const w = await world({
        payments: [
          { method: "CHECK", status: "PAID", amount: 60 },
          { status: "PAID", amount: 40 },
        ],
      });
      const res: any = await edit(w.o.id, cutDto(w.li.id, 3));
      expect(await rowsOf(w.invoiceId)).toEqual([
        ["CHECK", "PAID", 0],
        ["CASH", "PAID", 30],
      ]);
      const made = await advancesOf(w.customerId);
      expect(
        made.map((a) => [a.sourcePaymentId, a.method, a.reference, a.receivedAt, Number(a.amount)]),
      ).toEqual([
        [w.rows[0].id, "CHECK", "1000", w.rows[0].paidAt, 60],
        [w.rows[1].id, "CASH", null, w.rows[1].paidAt, 10],
      ]);
      expect([(await invoiceOf(w.invoiceId)).status, await dueOf(w.invoiceId)]).toEqual([
        "PAID",
        0,
      ]);
      expect(res.invoicesRestated[0]).toMatchObject({ creditCreated: 70, toStatus: "PAID" });
    }, 60_000);

    it("one payment that can pay it alone gives it alone, as before (30.00 newest, 70.00 older, excess 40.00)", async () => {
      const w = await world({
        payments: [
          { status: "PAID", amount: 30 },
          { status: "PAID", amount: 70 },
        ],
      });
      await edit(w.o.id, cutDto(w.li.id, 6));
      expect(await rowsOf(w.invoiceId)).toEqual([
        ["CASH", "PAID", 30],
        ["CASH", "PAID", 30],
      ]);
      const made = await advancesOf(w.customerId);
      expect(made.map((a) => [a.sourcePaymentId, Number(a.amount)])).toEqual([[w.rows[1].id, 40]]);
    }, 60_000);

    it("one payment of 100.00, the paid line taken off beside a free line: the row reads 0.00 and is still one row", async () => {
      const w = await world({ payments: [{ status: "PAID", amount: 100 }], freeLine: true });
      await edit(w.o.id, {
        replaceAll: false,
        items: [{ id: w.li.id, action: "CANCEL", deliveredTo: 0 }],
      });
      expect(Number((await invoiceOf(w.invoiceId)).total)).toBe(0);
      expect(await rowsOf(w.invoiceId)).toEqual([["CASH", "PAID", 0]]);
      expect(await creditsOf(w.customerId)).toEqual([[100, 100]]);
    }, 60_000);

    it("then deleting that order: refused, and the 100.00 credit and the row it names both stay", async () => {
      const w = await world({ payments: [{ status: "PAID", amount: 100 }], freeLine: true });
      // nothing left delivered, or ORDER_DELETE_HAS_DELIVERED answers first
      await raw.orderItem.update({ where: { id: w.o.lineItems[1].id }, data: { deliveredQty: 0 } });
      await edit(w.o.id, {
        replaceAll: false,
        items: [{ id: w.li.id, action: "CANCEL", deliveredTo: 0 }],
      });
      const got = await tenantCtx
        .run(tenantId, () => orders.deleteOrder(w.o.id, admin()))
        .catch((e: any) => e.getResponse?.() ?? e);
      expect(got).toMatchObject({ code: "ORDER_HAS_PAYMENT_CREDIT" });
      expect(await rowsOf(w.invoiceId)).toEqual([["CASH", "PAID", 0]]);
      expect(await creditsOf(w.customerId)).toEqual([[100, 100]]);
    }, 60_000);

    it("already overpaid by 20.00, cut by 20.00: the whole 40.00 becomes credit and the answer says so", async () => {
      const w = await world({ payments: [{ status: "PAID", amount: 120 }] });
      const res: any = await edit(w.o.id, cutDto(w.li.id, 8));
      expect(await rowsOf(w.invoiceId)).toEqual([["CASH", "PAID", 80]]);
      expect(await creditsOf(w.customerId)).toEqual([[40, 40]]);
      expect(res.invoicesRestated[0]).toMatchObject({ creditCreated: 40, toStatus: "PAID" });
    }, 60_000);

    it("an uncleared check of 60.00 beside cash 60.00: the cash gives what it can; past it, today's sentence", async () => {
      const pays: Pay[] = [
        { method: "CHECK", status: "PENDING", amount: 60 },
        { status: "PAID", amount: 60 },
      ];
      const ok = await world({ payments: pays });
      await edit(ok.o.id, cutDto(ok.li.id, 7)); // 120.00 held on 70.00: 50.00 from the cash
      expect(await rowsOf(ok.invoiceId)).toEqual([
        ["CHECK", "PENDING", 60],
        ["CASH", "PAID", 10],
      ]);
      expect(await creditsOf(ok.customerId)).toEqual([[50, 50]]);
      const no = await world({ payments: pays });
      const before = await snapshot(no.o.id);
      await expect(edit(no.o.id, cutDto(no.li.id, 5))).rejects.toMatchObject(
        refusal("UNCONFIRMED"), // 70.00 is more than the 60.00 of cash
      );
      expect(await snapshot(no.o.id)).toEqual(before);
    }, 60_000);

    describe("paid 50.00 in cash and 50.00 with the customer's own credit", () => {
      const pays: Pay[] = [
        { status: "PAID", amount: 50 },
        { method: "ADVANCE", status: "PAID", amount: 50 },
      ];
      it("cut to 60.00: 40.00 goes back to that credit, the cash is untouched", async () => {
        const w = await world({ payments: pays });
        const res: any = await edit(w.o.id, cutDto(w.li.id, 6));
        expect(await rowsOf(w.invoiceId)).toEqual([
          ["CASH", "PAID", 50],
          ["ADVANCE", "PAID", 10],
        ]);
        expect(await creditsOf(w.customerId)).toEqual([[50, 40]]);
        expect(res.invoicesRestated[0]).toMatchObject({ creditReturned: 40, toStatus: "PAID" });
        expect(res.invoicesRestated[0].creditCreated).toBeUndefined();
      }, 60_000);
      it("cut to 30.00: 50.00 back to the credit, then 20.00 of new credit from the cash", async () => {
        const w = await world({ payments: pays });
        const res: any = await edit(w.o.id, cutDto(w.li.id, 3));
        expect(await rowsOf(w.invoiceId)).toEqual([["CASH", "PAID", 30]]);
        expect(await creditsOf(w.customerId)).toEqual([
          [50, 50],
          [20, 20],
        ]);
        expect(res.invoicesRestated[0]).toMatchObject({ creditReturned: 50, creditCreated: 20 });
      }, 60_000);
    });

    describe("paid 100.00, cut to 60.00, then raised", () => {
      it("to 100.00: due 0.00, own credit used, an unrelated 25.00 untouched, and the history says so", async () => {
        const w = await world({ payments: [{ status: "PAID", amount: 100 }] });
        const other = await otherCredit(w.customerId, 25);
        await edit(w.o.id, cutDto(w.li.id, 6));
        commissionSync.mockClear();
        const res: any = await edit(w.o.id, cutDto(w.li.id, 10));
        expect([(await invoiceOf(w.invoiceId)).status, await dueOf(w.invoiceId)]).toEqual([
          "PAID",
          0,
        ]);
        expect(await creditsOf(w.customerId)).toEqual([
          [25, 25],
          [40, 0],
        ]);
        expect(
          Number((await raw.advancePayment.findUniqueOrThrow({ where: { id: other.id } })).balance),
        ).toBe(25);
        expect(res.invoicesRestated[0]).toMatchObject({ creditUsed: 40, toStatus: "PAID" });
        expect(commissionSync.mock.calls.some((c) => c[0] === w.invoiceId)).toBe(true);
        const history = await readAuditHistory(
          raw as any,
          {
            tenantId,
            tenantContext: null,
            entity: { type: "invoice", id: w.invoiceId },
            costVisible: false,
          } as any,
        );
        expect(history.entries.map((e) => [e.action, e.reason])).toContainEqual([
          "customer-credit.applied",
          "$40.00 of this invoice's credit was used",
        ]);
      }, 60_000);

      it("to 80.00: due 0.00, 20.00 of its credit left", async () => {
        const w = await world({ payments: [{ status: "PAID", amount: 100 }] });
        await edit(w.o.id, cutDto(w.li.id, 6));
        await edit(w.o.id, cutDto(w.li.id, 8));
        expect(await dueOf(w.invoiceId)).toBe(0);
        expect(await creditsOf(w.customerId)).toEqual([[40, 20]]);
      }, 60_000);

      it("to 100.00 with 15.00 already spent on another invoice: 15.00 due, the other invoice unchanged", async () => {
        const w = await world({ payments: [{ status: "PAID", amount: 100 }] });
        await edit(w.o.id, cutDto(w.li.id, 6));
        const [own] = await advancesOf(w.customerId);
        const other = await raw.invoice.create({
          data: {
            tenantId,
            customerId: w.customerId,
            invoiceNumber: `INV-${randomUUID().slice(0, 8)}`,
            status: "PAID",
            subtotal: "15.00",
            total: "15.00",
          },
        });
        invoiceIds.push(other.id);
        await raw.invoicePayment.create({
          data: {
            tenantId,
            invoiceId: other.id,
            amount: 15,
            method: "ADVANCE",
            advancePaymentId: own.id,
          },
        });
        await raw.advancePayment.update({ where: { id: own.id }, data: { balance: 25 } });
        const rows = await rowsOf(other.id);
        await edit(w.o.id, cutDto(w.li.id, 10));
        expect([(await invoiceOf(w.invoiceId)).status, await dueOf(w.invoiceId)]).toEqual([
          "PARTIAL",
          15,
        ]);
        expect(await creditsOf(w.customerId)).toEqual([[40, 0]]);
        expect([await rowsOf(other.id), (await invoiceOf(other.id)).status]).toEqual([
          rows,
          "PAID",
        ]);
      }, 60_000);

      it("a kept overpayment of the same payment is not this invoice's credit and stays", async () => {
        const w = await world({ payments: [{ status: "PAID", amount: 100 }] });
        await raw.advancePayment.create({
          data: {
            tenantId,
            customerId: w.customerId,
            amount: 30,
            balance: 30,
            method: "CASH",
            sourcePaymentId: w.rows[0].id,
          },
        });
        await edit(w.o.id, cutDto(w.li.id, 9));
        await edit(w.o.id, cutDto(w.li.id, 10));
        expect(await creditsOf(w.customerId)).toEqual([
          [30, 30],
          [10, 0],
        ]);
      }, 60_000);

      it("and cut again to 60.00: the credit comes back whole, the payment row does not move", async () => {
        const w = await world({ payments: [{ status: "PAID", amount: 100 }] });
        await edit(w.o.id, cutDto(w.li.id, 6));
        await edit(w.o.id, cutDto(w.li.id, 10));
        await edit(w.o.id, cutDto(w.li.id, 6));
        expect(await rowsOf(w.invoiceId)).toEqual([["CASH", "PAID", 60]]);
        expect(await creditsOf(w.customerId)).toEqual([[40, 40]]);
      }, 60_000);
    });

    describe("the check bounces afterwards: every credit it made is gone, once", () => {
      const check: Pay[] = [{ method: "CHECK", status: "PAID", amount: 100 }];
      const live = async (invoiceId: string) =>
        (await rowsOf(invoiceId)).filter((r) => r[1] !== "VOID");
      it("after a cut to 60.00", async () => {
        const w = await world({ payments: check });
        await edit(w.o.id, cutDto(w.li.id, 6));
        await bounce(w.invoiceId, w.rows[0].id);
        expect(await live(w.invoiceId)).toEqual([]);
        expect(await creditsOf(w.customerId)).toEqual([[40, 0]]);
        expect(await dueOf(w.invoiceId)).toBe(60);
      }, 60_000);
      it("after a cut and a raise that used the credit", async () => {
        const w = await world({ payments: check });
        await edit(w.o.id, cutDto(w.li.id, 6));
        await edit(w.o.id, cutDto(w.li.id, 10));
        await bounce(w.invoiceId, w.rows[0].id);
        expect(await live(w.invoiceId)).toEqual([]);
        expect(await creditsOf(w.customerId)).toEqual([[40, 0]]);
        expect(await dueOf(w.invoiceId)).toBe(100);
      }, 60_000);
      it("after its row went down to 0.00 beside a cash payment", async () => {
        const w = await world({
          payments: [
            { method: "CHECK", status: "PAID", amount: 60 },
            { status: "PAID", amount: 40 },
          ],
        });
        await edit(w.o.id, cutDto(w.li.id, 3));
        await bounce(w.invoiceId, w.rows[0].id);
        expect(await live(w.invoiceId)).toEqual([["CASH", "PAID", 30]]);
        expect(await creditsOf(w.customerId)).toEqual([
          [60, 0],
          [10, 10],
        ]);
        expect(await dueOf(w.invoiceId)).toBe(0);
      }, 60_000);
    });
  });

  describe("races (the invoice row lock serializes a cut and a staff edit)", () => {
    const moneyOf = async (invoiceId: string, customerId: string) => {
      const rows = await raw.invoicePayment.findMany({ where: { invoiceId } });
      const adv = await advancesOf(customerId);
      return [rows, adv] as const;
    };

    it("a cut and a staff edit of R to a DIFFERENT amount in parallel: one order wins, never both (no double credit)", async () => {
      const w = await world({ payments: [{ status: "PAID", amount: 100 }] });
      const settled = await Promise.allSettled([
        edit(w.o.id, cutDto(w.li.id, 8)), // 100.00 to 80.00
        tenantCtx.run(tenantId, () =>
          (orders.invoicesService as InvoicesService).updatePayment(
            w.invoiceId,
            w.rows[0].id,
            { amount: 70, notes: "checked by staff" } as any, // a real interleave: 70.00, not the cut's 80.00
            { user: admin() } as any,
          ),
        ),
      ]);
      const [rows, adv] = await moneyOf(w.invoiceId, w.customerId);
      const money = [rows.map((r) => Number(r.amount)), adv.map((a) => Number(a.amount))];
      if (settled[1].status === "rejected") {
        // the cut committed first: its kept credit locks the amount edit
        expect((settled[1].reason as any)?.response?.code).toBe("KEPT_CREDIT_AMOUNT_LOCKED");
        expect(settled[0].status).toBe("fulfilled");
        expect(money).toEqual([[80], [20]]);
      } else {
        // the edit committed first (row 70.00): the cut then finds no excess, so no credit is made
        expect(settled[0].status).toBe("fulfilled");
        expect(money).toEqual([[70], []]);
      }
    }, 60_000);

    it("W-2591: a raise while someone else is spending the same credit: 409 ADVANCE_BALANCE_CHANGED, nothing saved; saved again it uses what is left", async () => {
      const w = await world({ payments: [{ status: "PAID", amount: 100 }] });
      await edit(w.o.id, cutDto(w.li.id, 6));
      const [own] = await advancesOf(w.customerId);
      const before = await snapshot(w.o.id);
      const other = await pool.connect();
      try {
        // the other spender holds the credit's row, 30.00 of its 40.00 drawn and not committed yet
        await other.query("BEGIN");
        await other.query('UPDATE "AdvancePayment" SET balance = 10 WHERE id = $1', [own.id]);
        const raise = edit(w.o.id, cutDto(w.li.id, 10)).then(
          () => "saved",
          (e: any) => e?.response?.code ?? String(e),
        );
        for (let i = 0; ; i += 1) {
          const { rows } = await pool.query(
            `SELECT 1 FROM pg_stat_activity WHERE datname = current_database()
               AND wait_event_type = 'Lock' AND query ILIKE '%AdvancePayment%'`,
          );
          if (rows.length > 0) break;
          if (i > 200) throw new Error("the raise never waited on the credit's row");
          await new Promise((r) => setTimeout(r, 25));
        }
        await other.query("COMMIT");
        expect(await raise).toBe("ADVANCE_BALANCE_CHANGED");
      } finally {
        other.release();
      }
      expect(await snapshot(w.o.id)).toEqual(before);
      await edit(w.o.id, cutDto(w.li.id, 10));
      const [rows, adv] = await moneyOf(w.invoiceId, w.customerId);
      expect(rows.map((r) => [r.method, Number(r.amount)]).sort()).toEqual([
        ["ADVANCE", 10],
        ["CASH", 60],
      ]);
      expect(adv.map((a) => Number(a.balance))).toEqual([0]);
    }, 60_000);

    it("two concurrent cuts are accepted in turn (the second is not blocked); the row ends at the lower total and every dollar is on the invoice or in unspent credit", async () => {
      const w = await world({ payments: [{ status: "PAID", amount: 100 }] });
      const settled = await Promise.allSettled([
        edit(w.o.id, cutDto(w.li.id, 8)),
        edit(w.o.id, cutDto(w.li.id, 6)),
      ]);
      // both are accepted: the invoice row lock runs them in turn; a refused-both run fails here
      expect(settled.map((x) => x.status)).toEqual(["fulfilled", "fulfilled"]);
      const [rows, adv] = await moneyOf(w.invoiceId, w.customerId);
      const state = {
        rows: rows.map((r) => [r.method, Number(r.amount)]).sort(),
        credits: adv.map((a) => [Number(a.amount), Number(a.balance)]),
      };
      // the lower cut wins the row; W-2591: a raise back to 80.00 uses 20.00 of the 40.00 the first cut kept
      expect([
        {
          rows: [["CASH", 60]],
          credits: [
            [20, 20],
            [20, 20],
          ],
        }, // 8 then 6
        {
          rows: [
            ["ADVANCE", 20],
            ["CASH", 60],
          ],
          credits: [[40, 20]],
        }, // 6 then 8
      ]).toContainEqual(state);
      // the 100.00 received is on the invoice or still unspent, never both
      const onInvoice = rows.reduce((t, r) => t + Number(r.amount), 0);
      expect(onInvoice + adv.reduce((t, a) => t + Number(a.balance), 0)).toBe(100);
    }, 60_000);
  });

  describe.each([
    ["switch on", true, "PARTIALLY_DELIVERED"],
    ["switch off, delivered", false, "DELIVERED"],
    ["switch off, put back in progress", false, "PARTIALLY_DELIVERED"],
  ] as const)(
    "W-3353: the person chose, credit or the payment's own amount: %s",
    (_n, led, status) => {
      beforeEach(() => {
        invoiceLedOn = led;
      });
      const paid100 = async () => {
        const w = await world({ payments: [{ status: "PAID", amount: 100 }], freeLine: true });
        await raw.order.update({ where: { id: w.o.id }, data: { status } });
        return w;
      };
      type W = Awaited<ReturnType<typeof paid100>>;
      const price = (w: W, unitPrice: number, paidCut?: object) =>
        edit(w.o.id, { items: [{ id: w.li.id, action: "UPDATE", qty: 10, unitPrice }], paidCut });
      const CREDIT = { answer: "CREDIT" };
      const correct = (w: W) => ({
        ...{ answer: "PAYMENT", paymentId: w.rows[0].id, from: 100, to: 80 },
      });
      /** Total, status, payment rows, credit balances. */
      const money = async (w: W) => {
        const inv = await invoiceOf(w.invoiceId);
        const rows = await raw.invoicePayment.findMany({
          where: { invoiceId: w.invoiceId },
          orderBy: { amount: "desc" },
        });
        const credit = await advancesOf(w.customerId);
        return [
          Number(inv.total),
          inv.status,
          rows.map((r) => Number(r.amount)),
          credit.map((a) => Number(a.balance)),
        ];
      };
      const codeOf = (r: PromiseSettledResult<unknown>) =>
        r.status === "fulfilled" ? "saved" : r.reason?.response?.code;

      if (!led)
        it("nothing chosen: asked, with both figures, and nothing is written", async () => {
          const w = await paid100();
          const before = await snapshot(w.o.id);
          const { invoiceId } = w;
          await expect(price(w, 8)).rejects.toMatchObject({
            status: 409,
            response: {
              ...{ code: "ORDER_EDIT_WOULD_OVERPAY", paid: 100, projectedTotal: 80, excess: 20 },
              choices: {
                credit: 20,
                correctPayment: { invoiceId, paymentId: w.rows[0].id, from: 100, to: 80 },
              },
            },
          });
          expect(await snapshot(w.o.id)).toEqual(before);
        }, 60_000);

      const besideCredit = async () => {
        const payments: Pay[] = [
          { status: "PAID", amount: 50 },
          { method: "ADVANCE", status: "PAID", amount: 50 },
        ];
        const w = await world({ payments, freeLine: true });
        await raw.order.update({ where: { id: w.o.id }, data: { status } });
        return w;
      };
      const typed = { answer: "PAYMENT", from: 50, to: 30 };
      if (!led)
        it("cash 50.00 and credit 50.00, down to 30.00: the question names the 50.00 that goes back either way", async () => {
          const w = await besideCredit();
          const before = await snapshot(w.o.id);
          const cash = w.rows.find((r) => r.method === "CASH")!.id;
          const asked: any = await price(w, 3).catch((e: any) => e.getResponse());
          expect(asked.choices).toEqual({
            ...{ credit: 20, creditReturned: 50 },
            correctPayment: { invoiceId: w.invoiceId, paymentId: cash, from: 50, to: 30 },
          });
          expect(await snapshot(w.o.id)).toEqual(before);
          await price(w, 3, { ...typed, paymentId: cash });
          expect(await money(w)).toEqual([30, "PAID", [30], [50]]);
        }, 60_000);

      it("only applied credit comes off: nothing is asked, and a payment answer changes no payment", async () => {
        for (const answer of [undefined, typed]) {
          const w = await besideCredit();
          const cash = w.rows.find((r) => r.method === "CASH")!.id;
          await price(w, 6, answer && { ...answer, paymentId: cash });
          expect(await money(w)).toEqual([60, "PAID", [50, 10], [40]]);
        }
      }, 60_000);

      it("credit of which 15.00 was spent: up again 5.00 comes back and 15.00 is owed", async () => {
        const w = await paid100();
        await price(w, 8, CREDIT);
        const [{ id }] = await advancesOf(w.customerId);
        await raw.advancePayment.update({ where: { id }, data: { balance: "5.00" } });
        await price(w, 10);
        expect(await money(w)).toEqual([100, "PARTIAL", [80, 5], [0]]);
      }, 60_000);

      it("credit: 80.00 and credit 20.00; up again the credit pays it", async () => {
        const w = await paid100();
        await price(w, 8, CREDIT);
        expect(await money(w)).toEqual([80, "PAID", [80], [20]]);
        await price(w, 10);
        expect(await money(w)).toEqual([100, "PAID", [80, 20], [0]]);
      }, 60_000);

      it("the payment: 80.00, no credit, one history row with the person; up again owes 20.00", async () => {
        const w = await paid100();
        await price(w, 8, correct(w));
        expect(await money(w)).toEqual([80, "PAID", [80], []]);
        const where = { tenantId, action: "payment.edited", entityId: w.rows[0].id };
        const [row, ...more] = await raw.auditLog.findMany({ where });
        expect([more, row.userId]).toEqual([[], adminUserId]);
        expect(row.meta).toMatchObject({ before: { amount: 100 }, after: { amount: 80 } });
        await price(w, 10);
        expect(await money(w)).toEqual([100, "PARTIAL", [80], []]);
      }, 60_000);

      it("a figure that no longer holds: asked again, nothing written", async () => {
        const w = await paid100();
        const where = { id: w.rows[0].id };
        await raw.invoicePayment.update({ where, data: { amount: "90.00" } });
        const before = await snapshot(w.o.id);
        await expect(price(w, 8, correct(w))).rejects.toMatchObject({
          status: 409,
          response: {
            ...{ code: "ORDER_EDIT_WOULD_OVERPAY", paid: 90, projectedTotal: 80, excess: 10 },
            choices: { credit: 10, correctPayment: { paymentId: w.rows[0].id, from: 90, to: 80 } },
          },
        });
        expect(await snapshot(w.o.id)).toEqual(before);
      }, 60_000);

      it.each([
        [90, 10],
        [150, 70],
      ])(
        "the page showed credit 20.00 and the payment is now %i.00: asked again, nothing written",
        async (now, credit) => {
          const w = await paid100();
          const where = { id: w.rows[0].id };
          await raw.invoicePayment.update({ where, data: { amount: now } });
          const before = await snapshot(w.o.id);
          await expect(price(w, 8, { ...CREDIT, credit: 20 })).rejects.toMatchObject({
            status: 409,
            response: {
              ...{ code: "ORDER_EDIT_WOULD_OVERPAY", paid: now, excess: credit },
              message: PAYMENTS_CHANGED,
              choices: { credit, correctPayment: { paymentId: w.rows[0].id, from: now, to: 80 } },
            },
          });
          expect(await snapshot(w.o.id)).toEqual(before);
          await price(w, 8, { ...CREDIT, credit });
          expect(await money(w)).toEqual([80, "PAID", [80], [credit]]);
          await price(w, 8, { ...CREDIT, credit });
          expect(await money(w)).toEqual([80, "PAID", [80], [credit]]);
        },
        60_000,
      );

      it("the payment write fails, or a step after it: price, invoice and payment are as before", async () => {
        const w = await paid100();
        const before = await snapshot(w.o.id);
        const name = `w3353_${run}_${w.rows[0].id.slice(0, 8)}`;
        await raw.$executeRawUnsafe(
          `CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'forced'; END $$`,
        );
        try {
          await raw.$executeRawUnsafe(
            `CREATE TRIGGER ${name} BEFORE UPDATE ON "InvoicePayment" FOR EACH ROW WHEN (OLD.id = '${w.rows[0].id}') EXECUTE FUNCTION ${name}()`,
          );
          await expect(price(w, 8, correct(w))).rejects.toThrow("forced");
        } finally {
          await raw.$executeRawUnsafe(`DROP FUNCTION ${name}() CASCADE`);
        }
        expect(await snapshot(w.o.id)).toEqual(before);

        let lowered = 0;
        commissionSync.mockImplementation(async (id: string, tx: any) => {
          const row = await tx?.invoicePayment.findFirst({ where: { invoiceId: id } });
          if (Number(row?.amount) !== 80) return;
          lowered += 1;
          throw new Error("forced after the payment");
        });
        try {
          await expect(price(w, 8, correct(w))).rejects.toThrow("forced after the payment");
        } finally {
          commissionSync.mockReset().mockResolvedValue(undefined);
        }
        expect(lowered).toBe(1);
        expect(await snapshot(w.o.id)).toEqual(before);
      }, 60_000);

      it("two people at once: one credit of 20.00 at most, and a payment changed once", async () => {
        const both = await paid100();
        expect(
          (await Promise.allSettled([price(both, 8, CREDIT), price(both, 8, CREDIT)])).map(codeOf),
        ).toEqual(["saved", "saved"]);
        expect(await money(both)).toEqual([80, "PAID", [80], [20]]);

        const same = await paid100();
        const two = await Promise.allSettled(
          [correct(same), correct(same)].map((c) => price(same, 8, c)),
        );
        expect(two.map(codeOf)).toEqual(["saved", "saved"]); // the second finds nothing over
        expect(await money(same)).toEqual([80, "PAID", [80], []]);

        const mixed = await paid100();
        const choices = [CREDIT, correct(mixed)].map((c) => price(mixed, 8, c));
        expect((await Promise.allSettled(choices)).map(codeOf)).toEqual(["saved", "saved"]);
        const [total, status, payments, credits] = await money(mixed);
        expect([total, status, payments]).toEqual([80, "PAID", [80]]);
        expect([[], [20]]).toContainEqual(credits); // whichever came first
      }, 60_000);

      it("a payment lands during the save: the save waits, then asks again with the new figures", async () => {
        const w = await paid100();
        const other = await pool.connect();
        try {
          await other.query("BEGIN");
          await other.query('SELECT id FROM "Invoice" WHERE id = $1 FOR UPDATE', [w.invoiceId]);
          await other.query(
            `INSERT INTO "InvoicePayment" (id, "tenantId", "invoiceId", amount, method, status, "paidAt")
             VALUES ($1, $2, $3, 10, 'CASH', 'PAID', now())`,
            [randomUUID(), tenantId, w.invoiceId],
          );
          const saved = price(w, 8, correct(w)).then(
            () => "saved",
            (e: any) => e?.response,
          );
          for (let i = 0; ; i += 1) {
            const { rows } = await pool.query(
              `SELECT 1 FROM pg_stat_activity WHERE datname = current_database()
               AND wait_event_type = 'Lock' AND query ILIKE '%Invoice%'`,
            );
            if (rows.length > 0) break;
            if (i > 200) throw new Error("the save never waited on the invoice");
            await new Promise((r) => setTimeout(r, 25));
          }
          await other.query("COMMIT");
          expect(await saved).toMatchObject({
            ...{ code: "ORDER_EDIT_WOULD_OVERPAY", paid: 110, projectedTotal: 80, excess: 30 },
            choices: { credit: 30, whyNot: expect.stringContaining("more than one payment") },
          });
        } finally {
          other.release();
        }
        expect(await money(w)).toEqual([100, "PAID", [100, 10], []]);
      }, 60_000);
    },
  );
});
