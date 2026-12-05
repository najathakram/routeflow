/**
 * B1659 (HIGH, money; panel decision 2026-12-04, O2 AMENDED, PR-A): an order edit after delivery that its invoices
 * cannot follow is refused BEFORE any write (409 ORDER_INVOICES_NEED_REVIEW). On master the edit saved, the order's
 * total moved, and its invoice silently stayed behind: the in-place restatement bailed (an unlinked order line), or was
 * skipped (part invoiced) while the invoice lacked the lines the skip assumes are linked.
 *
 * The rule lives in ONE home (invoices/invoice-order-match.ts, `orderInvoiceReach`): REACHES and PART_IN_STEP save,
 * NO_INVOICE saves, OUT_OF_STEP refuses. Guards (A-4 to A-8) pin the shapes that must keep saving, and the written-off
 * refusal (B1607) that must keep winning.
 *
 * Real Postgres, a REAL OrdersService AND a REAL InvoicesService (the b1607-written-off-resync.db.spec.ts harness).
 * Collected only by jest.db.config.js.
 * SAFETY: one throwaway `qa-b1659-<run>` tenant approved by `assertTestTenant`; `afterAll` deletes exactly the rows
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
import { UpdateFromOrderService } from "../invoices/update-from-order";
import { writeOffInvoice } from "../invoices/invoice-write-off";
import { OUT_OF_STEP_EDIT_COPY } from "../invoices/invoice-order-match";
import { EditDryRun } from "./edit-overpay-judge";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

/** An order line: a catalog product unless `custom` names a free-text line. 10.00 each. */
type Line = { qty: number; invoicedQty: number; delivered?: number; custom?: string };
/** An invoice line: billing order line `line` (linked, or unlinked when `linked` is false), or a hand-added fee. */
type Item =
  | { line: number; qty: number; linked?: boolean; price?: number }
  | { fee: string; amount: number; taxRate?: number };
type Inv = { status: "DRAFT" | "SENT"; items: Item[] };

describeDb("B1659: a post-delivery order edit its invoices cannot follow is refused", () => {
  let pool: Pool;
  let raw: PrismaClient;
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let orders: any;
  const run = randomUUID().slice(0, 8);
  const slug = assertTestTenant(`qa-b1659-${run}`, "b1659-order-edit-invoice-sync.db.spec.ts");
  let tenantId = "";
  let customerId = "";
  let adminUserId = "";
  let operatorUserId = "";
  let driverUserId = "";
  let driverId = "";
  const userIds: string[] = [];
  const productIds: string[] = [];
  const orderIds: string[] = [];
  const routeIds: string[] = [];
  const runIds: string[] = [];

  const principal = (role: string, sub: string): JwtPayload =>
    ({
      sub,
      username: `${role}-${run}`,
      role,
      status: "ACTIVE",
      forcePasswordChange: false,
      tenantId,
      tenantSlug: slug,
    }) as JwtPayload;
  const admin = () => principal("TENANT_ADMIN", adminUserId);
  const operator = () => principal("OPERATOR", operatorUserId);
  const driver = () => principal("DRIVER", driverUserId);
  const edit = (orderId: string, dto: any, who: JwtPayload = operator()) =>
    tenantCtx.run(tenantId, () => orders.updateOrderItems(orderId, dto, who));

  async function product(): Promise<string> {
    const p = await raw.product.create({
      data: {
        name: `b1659 cola ${run} #${productIds.length + 1}`,
        unit: "ea",
        pricePerUnit: "10.00",
        currentStock: "90",
        tenantId,
      },
    });
    productIds.push(p.id);
    return p.id;
  }

  /** SA-429: the driver's own IN_PROGRESS run and a PENDING stop, so a driver may edit the order. */
  async function driverStop(): Promise<{ routeRunId: string; routeRunStopId: string }> {
    const route = await raw.route.create({
      data: { name: `b1659 route ${run}-${routeIds.length}`, tenantId } as any,
    });
    routeIds.push(route.id);
    const routeStop = await raw.routeStop.create({
      data: { tenantId, routeId: route.id, stopNumber: 1, customerId } as any,
    });
    const rr = await raw.routeRun.create({
      data: {
        tenantId,
        routeId: route.id,
        scheduledDate: new Date("2026-12-04T00:00:00.000Z"),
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
    return { routeRunId: rr.id, routeRunStopId: stop.id };
  }

  async function fixture(opts: {
    status: string;
    lines: Line[];
    invoices: Inv[];
    onRun?: boolean;
  }) {
    const pids: Array<string | null> = [];
    for (const l of opts.lines) pids.push(l.custom ? null : await product());
    const total = opts.lines.reduce((s, l) => s + l.qty * 10, 0).toFixed(2);
    const o = await raw.order.create({
      data: {
        customerId,
        tenantId,
        status: opts.status as any,
        subtotal: total,
        total,
        ...(opts.onRun ? await driverStop() : {}),
        lineItems: {
          create: opts.lines.map((l, k) => ({
            tenantId,
            productId: pids[k],
            ...(l.custom ? { name: l.custom } : {}),
            qty: l.qty,
            deliveredQty: l.delivered ?? 0,
            invoicedQty: l.invoicedQty,
            unitPrice: "10.00",
            subtotal: (l.qty * 10).toFixed(2),
          })),
        },
      },
      include: { lineItems: true },
    });
    orderIds.push(o.id);
    const lis = opts.lines.map((l, k) =>
      o.lineItems.find((li) => (l.custom ? li.name === l.custom : li.productId === pids[k]))!,
    );
    for (let k = 0; k < opts.lines.length; k += 1) {
      const delivered = opts.lines[k].delivered ?? 0;
      if (delivered <= 0) continue;
      await raw.deliveryMutation.create({
        data: {
          orderId: o.id,
          orderItemId: lis[k].id,
          productId: pids[k],
          routeRunStopId: null,
          driverId: null,
          type: "DELIVERED",
          quantityDelivered: delivered,
          note: "OFFICE_MARKED",
          tenantId,
        },
      });
    }
    const invs: Array<{ id: string; invoiceNumber: string }> = [];
    for (const spec of opts.invoices) {
      const items = spec.items.map((it) =>
        "fee" in it
          ? {
              tenantId,
              orderItemId: null,
              productId: null,
              description: it.fee,
              qty: 1,
              unitPrice: it.amount.toFixed(2),
              subtotal: it.amount.toFixed(2),
              ...(it.taxRate ? { taxRate: it.taxRate } : {}),
            }
          : {
              tenantId,
              orderItemId: it.linked === false ? null : lis[it.line].id,
              productId: pids[it.line],
              description: opts.lines[it.line].custom ?? "cola",
              qty: it.qty,
              // `price` makes the invoice line disagree with its 10.00 order line: an exact pair is relinked (B1659 PR-B).
              unitPrice: (it.price ?? 10).toFixed(2),
              subtotal: (it.qty * (it.price ?? 10)).toFixed(2),
            },
      );
      const sum = items.reduce((s, it) => s + Number(it.subtotal), 0).toFixed(2);
      const feeTax = spec.items.reduce(
        (s, it) => s + ("fee" in it ? it.amount * (it.taxRate ?? 0) : 0),
        0,
      );
      invs.push(
        await raw.invoice.create({
          data: {
            tenantId,
            customerId,
            orderId: o.id,
            invoiceNumber: `INV-B1659-${randomUUID().slice(0, 8)}`,
            status: spec.status,
            subtotal: sum,
            taxAmount: feeTax.toFixed(2),
            total: (Number(sum) + feeTax).toFixed(2),
            items: { create: items } as any,
          },
        }),
      );
    }
    return { o, lis, invs, extraProductId: await product() };
  }

  /** Everything an edit could write: the order header, its lines, its invoices and items, and its revisions. */
  const snapshot = async (orderId: string) => ({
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
    revisions: await raw.orderRevision.count({ where: { orderId } }),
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
  const refusedAs = (message: string) => ({
    refused: true,
    status: 409,
    code: "ORDER_INVOICES_NEED_REVIEW",
    message,
  });
  const saved = { refused: false, status: null, code: null, message: null };
  const money = async (id: string) =>
    Number((await raw.invoice.findUniqueOrThrow({ where: { id } })).total).toFixed(2);
  const orderTotal = async (id: string) =>
    Number((await raw.order.findUniqueOrThrow({ where: { id } })).total).toFixed(2);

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
      logger: new Logger("b1659-invoices"),
    });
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
      fromOrder: new UpdateFromOrderService(prisma, invoices),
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
    tenantId = (await raw.tenant.create({ data: { slug, name: `b1659 ${slug}` } })).id;
    const user = async (role: string, tag: string) => {
      const u = await raw.user.create({
        data: {
          email: `${tag}-${run}@example.test`,
          username: `${tag}-${run}`,
          role,
          tenantId,
        } as any,
      });
      userIds.push(u.id);
      return u.id;
    };
    adminUserId = await user("TENANT_ADMIN", "a");
    operatorUserId = await user("OPERATOR", "o");
    driverUserId = await user("DRIVER", "d");
    driverId = (await raw.driver.create({ data: { userId: driverUserId, tenantId } as any })).id;
    customerId = (
      await raw.customer.create({
        data: {
          userId: await user("CUSTOMER", "c"),
          businessName: "Acme Retail",
          contactName: "Tester",
          tenantId,
        },
      })
    ).id;
  }, 120_000);

  afterAll(async () => {
    await raw.auditLog.deleteMany({ where: { tenantId } });
    await raw.invoiceWriteOffEvent.deleteMany({ where: { tenantId } });
    await raw.deliveryMutation.deleteMany({ where: { orderId: { in: orderIds } } });
    await raw.invoicePayment.deleteMany({ where: { invoice: { orderId: { in: orderIds } } } });
    await raw.invoiceItem.deleteMany({ where: { invoice: { orderId: { in: orderIds } } } });
    await raw.invoice.deleteMany({ where: { orderId: { in: orderIds } } });
    await raw.orderRevision.deleteMany({ where: { orderId: { in: orderIds } } });
    await raw.orderItem.deleteMany({ where: { orderId: { in: orderIds } } });
    await raw.order.deleteMany({ where: { id: { in: orderIds } } });
    await raw.routeRunStop.deleteMany({ where: { routeRunId: { in: runIds } } });
    await raw.routeRun.deleteMany({ where: { id: { in: runIds } } });
    await raw.routeStop.deleteMany({ where: { routeId: { in: routeIds } } });
    await raw.route.deleteMany({ where: { id: { in: routeIds } } });
    await raw.driver.deleteMany({ where: { tenantId } });
    await raw.stockMovement.deleteMany({ where: { productId: { in: productIds } } });
    await raw.product.deleteMany({ where: { id: { in: productIds } } });
    await raw.customer.deleteMany({ where: { tenantId } });
    await raw.user.deleteMany({ where: { id: { in: userIds } } });
    await raw.tenant.deleteMany({ where: { id: tenantId } });
    await prisma?.$disconnect();
    await raw?.$disconnect();
    await pool?.end();
  }, 120_000);

  it("A-1 prod shape: a later edit of an order whose sole DRAFT has unlinked product lines is refused", async () => {
    // Part invoiced (skip true): line 1's 4 are billed on the DRAFT, but by a line that lost its link.
    const { o, invs, extraProductId } = await fixture({
      status: "OUT_FOR_DELIVERY",
      lines: [
        { qty: 6, invoicedQty: 6 },
        { qty: 4, invoicedQty: 0 },
      ],
      invoices: [
        {
          status: "DRAFT",
          items: [
            { line: 0, qty: 6 },
            { line: 1, qty: 4, linked: false },
          ],
        },
      ],
    });
    const before = await snapshot(o.id);
    const res = await outcome(
      edit(o.id, { replaceAll: false, items: [{ productId: extraProductId, qty: 5 }] }, admin()),
    );
    // Wrong value on master: saved; order 150.00, invoice 100.00, the new line invoicedQty 0.
    expect({ res, invoice: await money(invs[0].id), order: await orderTotal(o.id) }).toEqual({
      res: refusedAs(OUT_OF_STEP_EDIT_COPY.staff),
      invoice: "100.00",
      order: "100.00",
    });
    expect(await snapshot(o.id)).toEqual(before);
  }, 60_000);

  it("A-2 first edit: every held line fully invoiced, one invoice product line unlinked: refused", async () => {
    const { o, extraProductId } = await fixture({
      status: "DELIVERED",
      lines: [
        { qty: 10, invoicedQty: 10, delivered: 10 },
        { qty: 3, invoicedQty: 3, delivered: 3 },
      ],
      invoices: [
        {
          status: "DRAFT",
          items: [
            { line: 0, qty: 10 },
            // SUPERSEDED fixture (B1659 PR-B): an exact pair is relinked under the R-1 lock (B-11), so this pair disagrees.
            { line: 1, qty: 3, linked: false, price: 12 },
          ],
        },
      ],
    });
    const before = await snapshot(o.id);
    const res = await outcome(
      edit(o.id, { replaceAll: false, items: [{ productId: extraProductId, qty: 2 }] }),
    );
    expect(res).toEqual(refusedAs(OUT_OF_STEP_EDIT_COPY.staff));
    expect(await snapshot(o.id)).toEqual(before);
  }, 60_000);

  it("A-3 the driver adds a line on the poisoned order: refused in the driver's words", async () => {
    const { o, extraProductId } = await fixture({
      status: "OUT_FOR_DELIVERY",
      onRun: true,
      lines: [
        { qty: 6, invoicedQty: 6 },
        { qty: 4, invoicedQty: 0 },
      ],
      invoices: [
        {
          status: "DRAFT",
          items: [
            { line: 0, qty: 6 },
            { line: 1, qty: 4, linked: false },
          ],
        },
      ],
    });
    const before = await snapshot(o.id);
    const res = await outcome(
      edit(o.id, { replaceAll: false, items: [{ productId: extraProductId, qty: 1 }] }, driver()),
    );
    expect(res).toEqual(refusedAs(OUT_OF_STEP_EDIT_COPY.driver));
    expect(await snapshot(o.id)).toEqual(before);
  }, 60_000);

  it("A-4 guard: a partly delivered route order, drop-1 invoice SENT and linked, the driver edits a drop-2 line: saved", async () => {
    const { o, lis, invs } = await fixture({
      status: "PARTIALLY_DELIVERED",
      onRun: true,
      lines: [
        { qty: 6, invoicedQty: 6, delivered: 6 },
        { qty: 4, invoicedQty: 0 },
      ],
      invoices: [{ status: "SENT", items: [{ line: 0, qty: 6 }] }],
    });
    const res = await outcome(
      edit(o.id, { replaceAll: false, items: [{ id: lis[1].id, qty: 3 }] }, driver()),
    );
    expect({ res, invoice: await money(invs[0].id) }).toEqual({ res: saved, invoice: "60.00" });
    const edited = await raw.orderItem.findUniqueOrThrow({ where: { id: lis[1].id } });
    expect(Number(edited.qty)).toBe(3); // the remainder billed at delivery carries the edited quantity
  }, 60_000);

  it("A-5 guard: a part-billed order whose SENT invoice has a hand-added fee line: saved", async () => {
    const { o, extraProductId } = await fixture({
      status: "PARTIALLY_DELIVERED",
      lines: [
        { qty: 6, invoicedQty: 6, delivered: 6 },
        { qty: 4, invoicedQty: 0 },
      ],
      invoices: [
        {
          status: "SENT",
          items: [
            { line: 0, qty: 6 },
            { fee: "Delivery fee", amount: 5 },
          ],
        },
      ],
    });
    const res = await outcome(
      edit(o.id, { replaceAll: false, items: [{ productId: extraProductId, qty: 1 }] }),
    );
    expect(res).toEqual(saved);
  }, 60_000);

  it("A-6 guard: a lone 6-of-10 partial DRAFT, all linked, staff adds a line: saved, the DRAFT unchanged", async () => {
    const { o, invs, extraProductId } = await fixture({
      status: "PARTIALLY_DELIVERED",
      lines: [{ qty: 10, invoicedQty: 6, delivered: 6 }],
      invoices: [{ status: "DRAFT", items: [{ line: 0, qty: 6 }] }],
    });
    const res = await outcome(
      edit(o.id, { replaceAll: false, items: [{ productId: extraProductId, qty: 2 }] }),
    );
    expect({ res, draft: await money(invs[0].id) }).toEqual({ res: saved, draft: "60.00" });
  }, 60_000);

  it("A-7 guard: a mirror DRAFT, all linked, staff adds a line after delivery: saved and the DRAFT follows", async () => {
    const { o, invs, extraProductId } = await fixture({
      status: "DELIVERED",
      lines: [{ qty: 10, invoicedQty: 10, delivered: 10 }],
      invoices: [{ status: "DRAFT", items: [{ line: 0, qty: 10 }] }],
    });
    const res = await outcome(
      edit(o.id, { replaceAll: false, items: [{ productId: extraProductId, qty: 2 }] }),
    );
    const added = await raw.orderItem.findFirstOrThrow({
      where: { orderId: o.id, productId: extraProductId },
    });
    expect({
      res,
      draft: await money(invs[0].id),
      order: await orderTotal(o.id),
      addedInvoiced: Number(added.invoicedQty),
    }).toEqual({ res: saved, draft: "120.00", order: "120.00", addedInvoiced: 2 });
  }, 60_000);

  it("A-8 guard: a written-off invoice plus an unlinked line: the written-off refusal wins", async () => {
    const { o, invs, extraProductId } = await fixture({
      status: "OUT_FOR_DELIVERY",
      lines: [
        { qty: 4, invoicedQty: 4 },
        { qty: 2, invoicedQty: 2 },
      ],
      invoices: [
        {
          status: "SENT",
          items: [
            { line: 0, qty: 4 },
            { line: 1, qty: 2, linked: false },
          ],
        },
      ],
    });
    await tenantCtx.run(tenantId, () =>
      writeOffInvoice(
        { prisma, commissionEngine: { syncInvoiceCommissionSafe: async () => undefined } },
        { id: invs[0].id, status: "SENT" as any, orderId: o.id },
        { reason: "uncollectable" } as any,
        adminUserId,
      ),
    );
    const res = await outcome(
      edit(o.id, { replaceAll: false, items: [{ productId: extraProductId, qty: 1 }] }),
    );
    expect(res.code).toBe("INVOICE_ALREADY_WRITTEN_OFF");
  }, 60_000);

  it("A-9 (F1) a custom order line whose invoice line lost its link counts as an order line: refused", async () => {
    const { o, invs, extraProductId } = await fixture({
      status: "DELIVERED",
      lines: [
        { qty: 10, invoicedQty: 10, delivered: 10 },
        { qty: 5, invoicedQty: 5, delivered: 5, custom: "Custom tray" },
      ],
      invoices: [
        {
          status: "DRAFT",
          items: [
            { line: 0, qty: 10 },
            // SUPERSEDED fixture (B1659 PR-B): an exact pair is relinked (B-13), so this one disagrees (12.00 not 10.00).
            { line: 1, qty: 5, linked: false, price: 12 },
          ],
        },
      ],
    });
    const before = await snapshot(o.id);
    const res = await outcome(
      edit(o.id, { replaceAll: false, items: [{ productId: extraProductId, qty: 1 }] }),
    );
    expect({ res, invoice: await money(invs[0].id) }).toEqual({
      res: refusedAs(OUT_OF_STEP_EDIT_COPY.staff),
      invoice: "160.00", // 100.00 + 5 x 12.00, never plus the 50.00 order line a second time
    });
    expect(await snapshot(o.id)).toEqual(before);
  }, 60_000);

  // B1659 PR-K (quick-1430): a hand-added fee on the mirror DRAFT is kept with its own tax; r2-a's C1b beta loop.
  const FEE = { fee: "Delivery fee", amount: 10, taxRate: 0.08 };
  const mirror = (extra: Item[] = []) => ({
    status: "DRAFT" as const,
    items: [{ line: 0, qty: 6 }, { line: 1, qty: 4 }, ...extra],
  });
  const twoLines: Line[] = [
    { qty: 6, invoicedQty: 6, delivered: 6 },
    { qty: 4, invoicedQty: 4, delivered: 4 },
  ];

  it("K-1 r2-a's loop: a hand-added fee on the mirror DRAFT no longer blocks a staff edit", async () => {
    const { o, invs, extraProductId } = await fixture({
      status: "DELIVERED",
      lines: twoLines,
      invoices: [mirror([FEE])],
    });
    const feeRow = await raw.invoiceItem.findFirstOrThrow({
      where: { invoiceId: invs[0].id, description: "Delivery fee" },
    });
    const res = await outcome(
      edit(o.id, { replaceAll: false, items: [{ productId: extraProductId, qty: 2 }] }),
    );
    const inv = await raw.invoice.findUniqueOrThrow({ where: { id: invs[0].id } });
    const mints = await raw.orderItem.findFirst({
      where: { orderId: o.id, productId: extraProductId },
    });
    // Wrong value on master: res = refused, 409 UNLINKED_LINE (the loop); invoice and order stay at 100 / 100.
    expect({
      res,
      total: Number(inv.total).toFixed(2),
      subtotal: Number(inv.subtotal).toFixed(2),
      tax: Number(inv.taxAmount).toFixed(2),
      mintsInvoiced: mints ? Number(mints.invoicedQty) : null,
    }).toEqual({ res: saved, total: "130.80", subtotal: "130.00", tax: "0.80", mintsInvoiced: 2 });
    const kept = await raw.invoiceItem.findUnique({ where: { id: feeRow.id } });
    expect(Number(kept?.subtotal)).toBe(10); // the fee row keeps its id and subtotal
    // C1b's sheet agrees with the edit gate on this shape: the preview reads "in step" (outOfStep false) ...
    const sheet = await tenantCtx.run(tenantId, () =>
      (orders as any).fromOrder.preview(invs[0].id, {}),
    );
    expect(sheet.outOfStep).toBe(false);
    // ... and the combined save (no choices, the dry run's figures) on the same shape is also saved.
    const more = { replaceAll: false, items: [{ productId: extraProductId, qty: 3 }] };
    const dry = await edit(o.id, {
      ...more,
      invoiceUpdate: { invoiceId: invs[0].id, choices: {}, dryRun: true },
    } as any).then(
      () => {
        throw new Error("the dry run saved");
      },
      (e: any) => {
        if (e instanceof EditDryRun) return e.result as any;
        throw e;
      },
    );
    expect(dry).toMatchObject({ dryRun: true, wouldRefuse: null });
    const p = dry.invoicePreview;
    const again = await outcome(
      edit(o.id, {
        ...more,
        invoiceUpdate: {
          invoiceId: invs[0].id,
          choices: {},
          expectedUpdatedAt: p.updatedAt,
          expectedNewTotal: p.newInvoiceTotal,
          expectedOrderTotal: p.orderTotalAfter,
        },
      } as any),
    );
    expect(again).toEqual(saved);
    // The combined save keeps the fee too (Mac m5): same row id, subtotal 10, and the invoice total is its lines' sum.
    const tail = await raw.invoice.findUniqueOrThrow({
      where: { id: invs[0].id },
      include: { items: true },
    });
    const feeAfter = tail.items.find((it: any) => it.id === feeRow.id);
    expect(Number(feeAfter?.subtotal)).toBe(10);
    const linesSum = tail.items.reduce((acc: number, it: any) => acc + Number(it.subtotal), 0);
    expect(Number(tail.subtotal)).toBeCloseTo(linesSum, 2);
    expect(Number(tail.total)).toBeCloseTo(Number(tail.subtotal) + Number(tail.taxAmount), 2);
    expect(Number(tail.total).toFixed(2)).toBe("160.80");
  }, 60_000);

  it("K-7 the judge and the writer agree: a new custom line named like the DRAFT's fee is order-like, so both bail and the edit is refused", async () => {
    const { o, invs } = await fixture({
      status: "DELIVERED",
      lines: twoLines,
      invoices: [mirror([{ fee: "Handling", amount: 10, taxRate: 0.08 }])],
    });
    const before = await snapshot(o.id);
    const res = await outcome(
      edit(o.id, { replaceAll: false, items: [{ name: "Handling", qty: 1, unitPrice: 5 }] } as any),
    );
    expect(res).toEqual(refusedAs(OUT_OF_STEP_EDIT_COPY.staff)); // never saved silently
    expect(await snapshot(o.id)).toEqual(before);
    expect(await money(invs[0].id)).toBe("110.80");
  }, 60_000);
  it("K-7b (R-1640 M1) an unlinked line named like a LINKED custom order line is order-like with (ii) and (iii) true: both bail, the edit is refused", async () => {
    const { o } = await fixture({
      status: "DELIVERED",
      lines: [...twoLines, { qty: 1, invoicedQty: 1, delivered: 1, custom: "Handling" }],
      invoices: [
        {
          status: "DRAFT",
          items: [
            { line: 0, qty: 6 },
            { line: 1, qty: 4 },
            { line: 2, qty: 1 }, // the custom order line, linked and billed at its invoicedQty
            { fee: "Handling", amount: 10, taxRate: 0.08 }, // unlinked, named like it: order-like
          ],
        },
      ],
    });
    const before = await snapshot(o.id);
    // Removing `!isOrderLine(it)` from keptFeeLines keeps the unlinked line as a fee and this edit saves.
    const res = await outcome(
      edit(o.id, { replaceAll: false, items: [{ productId: await product(), qty: 2 }] }),
    );
    expect(res).toEqual(refusedAs(OUT_OF_STEP_EDIT_COPY.staff));
    expect(await snapshot(o.id)).toEqual(before);
  }, 60_000);

  // ── PR-B (provenance): an EXACT pair is relinked under the R-1 locks, so the edit reaches the invoice ──
  const linkOf = async (invoiceId: string, description: string) =>
    (await raw.invoiceItem.findFirstOrThrow({ where: { invoiceId, description } })).orderItemId;

  it("B-11 an exact pair heals and the edit reaches the invoice", async () => {
    const { o, lis, invs, extraProductId } = await fixture({
      status: "DELIVERED",
      lines: [
        { qty: 10, invoicedQty: 10, delivered: 10 },
        { qty: 3, invoicedQty: 3, delivered: 3 },
      ],
      invoices: [
        {
          status: "DRAFT",
          items: [
            { line: 0, qty: 10 },
            { line: 1, qty: 3, linked: false },
          ],
        },
      ],
    });
    const res = await outcome(
      edit(o.id, { replaceAll: false, items: [{ productId: extraProductId, qty: 2 }] }),
    );
    // findFirst, not OrThrow: a refused edit adds no line, and the red run should print what happened.
    const added = await raw.orderItem.findFirst({
      where: { orderId: o.id, productId: extraProductId },
    });
    const links = await raw.invoiceItem.findMany({
      where: { invoiceId: invs[0].id, orderItemId: { not: null } },
      select: { orderItemId: true },
    });
    expect({
      res,
      draft: await money(invs[0].id),
      order: await orderTotal(o.id),
      addedInvoiced: Number(added?.invoicedQty ?? -1),
      linkedTo: links.map((l) => l.orderItemId).sort(),
    }).toEqual({
      res: saved,
      draft: "150.00",
      order: "150.00",
      addedInvoiced: 2,
      linkedTo: [lis[0].id, lis[1].id, added?.id].sort(),
    });
  }, 60_000);

  it("B-12 the prod shape with a disagreeing pair stays refused and no link is written", async () => {
    const { o, invs, extraProductId } = await fixture({
      status: "DELIVERED",
      lines: [
        { qty: 10, invoicedQty: 10, delivered: 10 },
        { qty: 3, invoicedQty: 3, delivered: 3 },
      ],
      invoices: [
        {
          status: "DRAFT",
          items: [
            { line: 0, qty: 10 },
            { line: 1, qty: 3, linked: false, price: 12 },
          ],
        },
      ],
    });
    const before = await snapshot(o.id);
    const res = await outcome(
      edit(o.id, { replaceAll: false, items: [{ productId: extraProductId, qty: 2 }] }),
    );
    expect(res).toEqual(refusedAs(OUT_OF_STEP_EDIT_COPY.staff));
    expect(await snapshot(o.id)).toEqual(before);
    expect(
      await raw.invoiceItem.count({ where: { invoiceId: invs[0].id, orderItemId: null } }),
    ).toBe(1);
  }, 60_000);

  it("B-13 a custom order line with a lost link is linked, not kept beside a copy", async () => {
    const { o, lis, invs, extraProductId } = await fixture({
      status: "DELIVERED",
      lines: [
        { qty: 10, invoicedQty: 10, delivered: 10 },
        { qty: 5, invoicedQty: 5, delivered: 5, custom: "Custom tray" },
      ],
      invoices: [
        {
          status: "DRAFT",
          items: [
            { line: 0, qty: 10 },
            { line: 1, qty: 5, linked: false },
          ],
        },
      ],
    });
    const res = await outcome(
      edit(o.id, { replaceAll: false, items: [{ productId: extraProductId, qty: 1 }] }),
    );
    expect({
      res,
      draft: await money(invs[0].id),
      order: await orderTotal(o.id),
      customLink: await linkOf(invs[0].id, "Custom tray"),
    }).toEqual({ res: saved, draft: "160.00", order: "160.00", customLink: lis[1].id });
  }, 60_000);
});
