/**
 * B1607 (HIGH, money): a post-delivery order edit that touches no live delivered line (an ADDED line, or an
 * undelivered line on a PARTIALLY_DELIVERED order) skips the delivered-line decider, so mode 9 (a linked invoice
 * WRITTEN_OFF) never answers. The edit then reaches `syncInvoicesAfterEdit` → `resyncOrderInvoicesForEdit`, whose
 * `loadResyncInputs` rebuilds every non-VOID invoice (resync-plan.ts), WRITTEN_OFF included, with `preserveStatus`.
 * The written-off invoice keeps its status while its total moves, so its bad-debt ledger no longer equals what it
 * owes (invoice-write-off.ts rule 2: while WRITTEN_OFF, Σ amount = confirmedBalance).
 *
 * Rule (plan-w1504 Lens, the S3 ruling, 2026-12-03): before any write, refuse an edit the in-place re-sync would
 * restate when the order has a WRITTEN_OFF invoice: 409 with lockedCopy("WRITTEN_OFF") naming it, nothing written.
 * Never skip the invoice silently. Pins: (a) a held delivered line's routing was already refused (SA-1506 B6, at the
 * tail) and keeps the same code and sentence; a SENT invoice on the same shape still restates in place.
 *
 * Real Postgres, a REAL OrdersService AND a REAL InvoicesService (the harness of
 * delivered-line-correction.routing.db.spec.ts). The invoice is written off through the real writer
 * (`writeOffInvoice`), so its ledger event exists. Collected only by jest.db.config.js.
 * SAFETY: one throwaway `qa-b1607-<run>` tenant approved by `assertTestTenant`; `afterAll` deletes exactly the rows
 * this run created. Dummy data only.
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
import { writeOffInvoice } from "../invoices/invoice-write-off";
import { confirmedBalance } from "../invoices/invoice-balance-classify";
import { lockedCopy } from "./delivered-line-copy";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

type Line = { qty: number; delivered: number };

describeDb("B1607: a post-delivery edit never restates a WRITTEN_OFF invoice", () => {
  let pool: Pool;
  let raw: PrismaClient;
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let orders: any;
  const run = randomUUID().slice(0, 8);
  const slug = assertTestTenant(`qa-b1607-${run}`, "b1607-written-off-resync.db.spec.ts");
  let tenantId = "";
  const userIds: string[] = [];
  const customerIds: string[] = [];
  const productIds: string[] = [];
  const orderIds: string[] = [];
  const invoiceIds: string[] = [];
  let adminUserId = "";
  let invoicesSvc: any;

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

  async function product(): Promise<string> {
    const p = await raw.product.create({
      data: {
        name: `b1607 cola ${run} #${productIds.length + 1}`,
        unit: "ea",
        pricePerUnit: "10.00",
        currentStock: "90",
        tenantId,
      },
    });
    productIds.push(p.id);
    return p.id;
  }

  /**
   * An order in `orderStatus` whose lines (10.00 each) are all billed on ONE invoice (wholly invoiced, so the in-place
   * resync is not skipped). Delivered lines get an office row. The invoice is SENT, then written off through the real
   * writer when `writtenOff`.
   */
  async function fixture(opts: { orderStatus: string; lines: Line[]; writtenOff: boolean }) {
    const u = await raw.user.create({
      data: {
        email: `c${customerIds.length}-${run}@example.test`,
        username: `c${customerIds.length}-${run}`,
        role: "CUSTOMER",
        tenantId,
      },
    });
    userIds.push(u.id);
    const c = await raw.customer.create({
      data: { userId: u.id, businessName: "Acme Retail", contactName: "Tester", tenantId },
    });
    customerIds.push(c.id);
    const pids: string[] = [];
    for (let k = 0; k < opts.lines.length; k += 1) pids.push(await product());
    const total = opts.lines.reduce((s, l) => s + l.qty * 10, 0).toFixed(2);
    const o = await raw.order.create({
      data: {
        customerId: c.id,
        tenantId,
        status: opts.orderStatus as any,
        subtotal: total,
        total,
        lineItems: {
          create: opts.lines.map((l, k) => ({
            tenantId,
            productId: pids[k],
            qty: l.qty,
            deliveredQty: l.delivered,
            invoicedQty: l.qty,
            unitPrice: "10.00",
            subtotal: (l.qty * 10).toFixed(2),
          })),
        },
      },
      include: { lineItems: { orderBy: { createdAt: "asc" } } },
    });
    orderIds.push(o.id);
    const lis = opts.lines.map((_, k) => o.lineItems.find((li) => li.productId === pids[k])!);
    for (let k = 0; k < opts.lines.length; k += 1) {
      if (opts.lines[k].delivered <= 0) continue;
      await raw.deliveryMutation.create({
        data: {
          orderId: o.id,
          orderItemId: lis[k].id,
          productId: pids[k],
          routeRunStopId: null,
          driverId: null,
          type: "DELIVERED",
          quantityDelivered: opts.lines[k].delivered,
          note: "OFFICE_MARKED",
          tenantId,
        },
      });
    }
    const inv = await raw.invoice.create({
      data: {
        tenantId,
        customerId: c.id,
        orderId: o.id,
        invoiceNumber: `INV-B1607-${randomUUID().slice(0, 8)}`,
        status: "SENT",
        subtotal: total,
        total,
        items: {
          create: opts.lines.map((l, k) => ({
            tenantId,
            orderItemId: lis[k].id,
            productId: pids[k],
            description: "cola",
            qty: l.qty,
            unitPrice: "10.00",
            subtotal: (l.qty * 10).toFixed(2),
          })),
        } as any,
      },
    });
    invoiceIds.push(inv.id);
    if (opts.writtenOff)
      await tenantCtx.run(tenantId, () =>
        writeOffInvoice(
          {
            prisma,
            commissionEngine: { syncInvoiceCommissionSafe: async () => undefined },
          },
          { id: inv.id, status: "SENT" as any, orderId: o.id },
          { reason: "uncollectable" } as any,
          adminUserId,
        ),
      );
    return { o, lis, inv, extraProductId: await product() };
  }

  /** What the invoice reads now, and whether its bad-debt ledger still equals what it owes. */
  async function invoiceState(invoiceId: string) {
    const inv = await raw.invoice.findUniqueOrThrow({
      where: { id: invoiceId },
      include: { payments: true },
    });
    const events = await raw.invoiceWriteOffEvent.findMany({ where: { invoiceId } });
    const ledger = events.reduce((s, e) => s + Number(e.amount), 0);
    return {
      status: inv.status,
      total: Number(inv.total).toFixed(2),
      ledger: ledger.toFixed(2),
      owes: confirmedBalance(inv.total as any, inv.payments as any).toFixed(2),
    };
  }

  const snapshot = async (orderId: string) => ({
    order: await raw.order.findUniqueOrThrow({
      where: { id: orderId },
      select: { subtotal: true, total: true, status: true },
    }),
    lines: await raw.orderItem.findMany({ where: { orderId }, orderBy: { createdAt: "asc" } }),
    invoices: await raw.invoice.findMany({ where: { orderId }, orderBy: { id: "asc" } }),
    items: await raw.invoiceItem.findMany({
      where: { invoice: { orderId } },
      orderBy: { id: "asc" },
    }),
  });

  /** The edit's outcome as data, so a red run prints what happened instead of only "resolved". */
  const outcome = (p: Promise<unknown>) =>
    p.then(
      () => ({ refused: false, status: null, code: null, message: null }),
      (e: any) => ({
        refused: true,
        status: e?.status ?? null,
        code: e?.response?.code ?? null,
        message: e?.response?.message ?? e?.message ?? null,
      }),
    );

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
      logger: new Logger("b1607-invoices"),
    });
    invoicesSvc = invoices;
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
    tenantId = (await raw.tenant.create({ data: { slug, name: `b1607 ${slug}` } })).id;
    adminUserId = (
      await raw.user.create({
        data: {
          email: `a-${run}@example.test`,
          username: `a-${run}`,
          role: "TENANT_ADMIN",
          tenantId,
        },
      })
    ).id;
    userIds.push(adminUserId);
  }, 120_000);

  afterAll(async () => {
    await raw.auditLog.deleteMany({ where: { tenantId } });
    await raw.invoiceWriteOffEvent.deleteMany({ where: { tenantId } });
    await raw.deliveryMutation.deleteMany({ where: { orderId: { in: orderIds } } });
    await raw.invoicePayment.deleteMany({ where: { invoiceId: { in: invoiceIds } } });
    await raw.invoiceItem.deleteMany({ where: { invoice: { orderId: { in: orderIds } } } });
    await raw.invoice.deleteMany({ where: { orderId: { in: orderIds } } });
    await raw.orderRevision?.deleteMany?.({ where: { orderId: { in: orderIds } } });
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

  it("pin (a): an ADDED line on a reopened order that holds a delivered line stays refused with the written-off sentence, nothing written", async () => {
    const { o, inv, extraProductId } = await fixture({
      orderStatus: "CONFIRMED",
      lines: [{ qty: 10, delivered: 10 }],
      writtenOff: true,
    });
    const before = await snapshot(o.id);
    const res = await outcome(
      edit(o.id, { replaceAll: false, items: [{ productId: extraProductId, qty: 2 }] }),
    );
    // Already refused on master by SA-1506 B6's tail check (held-line routing only); B1607 moves that same rule ahead
    // of every write and widens it to every in-place routing, so this shape keeps its code and sentence.
    expect({ res, invoice: await invoiceState(inv.id) }).toEqual({
      res: {
        refused: true,
        status: 409,
        code: "INVOICE_ALREADY_WRITTEN_OFF",
        message: lockedCopy("WRITTEN_OFF", { invoiceNumber: inv.invoiceNumber }),
      },
      invoice: { status: "WRITTEN_OFF", total: "100.00", ledger: "100.00", owes: "100.00" },
    });
    expect(await snapshot(o.id)).toEqual(before);
  }, 60_000);

  it("REG-B1607 (b) an UNDELIVERED line cut on a PARTIALLY_DELIVERED order: refused with the written-off sentence, nothing written", async () => {
    const { o, lis, inv } = await fixture({
      orderStatus: "PARTIALLY_DELIVERED",
      lines: [
        { qty: 10, delivered: 10 },
        { qty: 5, delivered: 0 },
      ],
      writtenOff: true,
    });
    const before = await snapshot(o.id);
    const res = await outcome(
      edit(o.id, { replaceAll: false, items: [{ id: lis[1].id, qty: 3 }] }),
    );
    // Wrong value on master (observed): not refused; WRITTEN_OFF, total 130.00, ledger 150.00, owes 130.00.
    expect({ res, invoice: await invoiceState(inv.id) }).toEqual({
      res: {
        refused: true,
        status: 409,
        code: "INVOICE_ALREADY_WRITTEN_OFF",
        message: lockedCopy("WRITTEN_OFF", { invoiceNumber: inv.invoiceNumber }),
      },
      invoice: { status: "WRITTEN_OFF", total: "150.00", ledger: "150.00", owes: "150.00" },
    });
    expect(await snapshot(o.id)).toEqual(before);
  }, 60_000);

  it("REG-B1607 (c) an ADDED line on an OUT_FOR_DELIVERY order: refused with the written-off sentence, nothing written", async () => {
    const { o, inv, extraProductId } = await fixture({
      orderStatus: "OUT_FOR_DELIVERY",
      lines: [{ qty: 4, delivered: 0 }],
      writtenOff: true,
    });
    const before = await snapshot(o.id);
    const res = await outcome(
      edit(o.id, { replaceAll: false, items: [{ productId: extraProductId, qty: 1 }] }),
    );
    // Wrong value on master (observed): not refused; WRITTEN_OFF, total 50.00, ledger 40.00, owes 50.00.
    expect({ res, invoice: await invoiceState(inv.id) }).toEqual({
      res: {
        refused: true,
        status: 409,
        code: "INVOICE_ALREADY_WRITTEN_OFF",
        message: lockedCopy("WRITTEN_OFF", { invoiceNumber: inv.invoiceNumber }),
      },
      invoice: { status: "WRITTEN_OFF", total: "40.00", ledger: "40.00", owes: "40.00" },
    });
    expect(await snapshot(o.id)).toEqual(before);
  }, 60_000);

  it("pin: the same ADDED line on a SENT (not written off) invoice still restates it in place to 120.00", async () => {
    const { o, inv, extraProductId } = await fixture({
      orderStatus: "CONFIRMED",
      lines: [{ qty: 10, delivered: 10 }],
      writtenOff: false,
    });
    const res = await outcome(
      edit(o.id, { replaceAll: false, items: [{ productId: extraProductId, qty: 2 }] }),
    );
    expect({ res, invoice: await invoiceState(inv.id) }).toEqual({
      res: { refused: false, status: null, code: null, message: null },
      invoice: { status: "SENT", total: "120.00", ledger: "0.00", owes: "120.00" },
    });
  }, 60_000);

  it("REG-B1607 (d) a write-off that commits between the edit and its post-commit rebuild: the rebuild bails, the invoice is untouched", async () => {
    const { o, inv, extraProductId } = await fixture({
      orderStatus: "OUT_FOR_DELIVERY",
      lines: [{ qty: 4, delivered: 0 }],
      writtenOff: true,
    });
    // The edit (an added line of 1) committed first; the write-off then booked the invoice at 40.00; now the edit's
    // post-commit rebuild runs (order-edit-invoice-sync.ts -> resyncOrderInvoicesForEdit).
    await raw.orderItem.create({
      data: {
        tenantId,
        orderId: o.id,
        productId: extraProductId,
        qty: 1,
        unitPrice: "10.00",
        subtotal: "10.00",
      },
    });
    const rebuilt = await tenantCtx.run(tenantId, () =>
      invoicesSvc.resyncOrderInvoicesForEdit(o.id, 0),
    );
    // Wrong value without the writer's guard: rebuilt; WRITTEN_OFF, total 50.00, ledger 40.00, owes 50.00.
    expect({ rebuilt, invoice: await invoiceState(inv.id) }).toEqual({
      rebuilt: null,
      invoice: { status: "WRITTEN_OFF", total: "40.00", ledger: "40.00", owes: "40.00" },
    });
  }, 60_000);

  it("pin (e): a full payload (the delivered line restated unchanged, plus an added line) keeps the order-level code", async () => {
    const { o, lis, inv, extraProductId } = await fixture({
      orderStatus: "CONFIRMED",
      lines: [{ qty: 10, delivered: 10 }],
      writtenOff: true,
    });
    const before = await snapshot(o.id);
    const res = await outcome(
      edit(o.id, {
        replaceAll: false,
        items: [
          { id: lis[0].id, qty: 10 },
          { productId: extraProductId, qty: 2 },
        ],
      }),
    );
    expect({ res, invoice: await invoiceState(inv.id) }).toEqual({
      res: {
        refused: true,
        status: 409,
        code: "INVOICE_ALREADY_WRITTEN_OFF",
        message: lockedCopy("WRITTEN_OFF", { invoiceNumber: inv.invoiceNumber }),
      },
      invoice: { status: "WRITTEN_OFF", total: "100.00", ledger: "100.00", owes: "100.00" },
    });
    expect(await snapshot(o.id)).toEqual(before);
  }, 60_000);
});
