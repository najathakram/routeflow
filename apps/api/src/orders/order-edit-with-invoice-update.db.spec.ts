/**
 * B1659 C1b (panel decision 2026-12-04, SR-4, amendments 3 and 4): ONE request saves an order edit AND brings the
 * order's DRAFT invoice in step (`PATCH /orders/:id/items` with `invoiceUpdate`), all or nothing.
 *   - the confirm lands both in the edit's own transaction (C1-19), a stale figure refuses with a FRESH preview (C1-24/25);
 *   - a refused STAFF edit carries `invoicePreview`, a driver's or buyer's does not (C1-23, C1-26);
 *   - `dryRun` answers with the preview and `wouldRefuse`, writes and emits nothing, and consumes no revision (C1-27..30);
 *   - SR-4 (3): the combined write against a concurrent invoice-edit save: no deadlock, the later reads the earlier.
 * Real Postgres, a REAL OrdersService, InvoicesService and UpdateFromOrderService. Collected only by jest.db.config.js.
 * SAFETY: one throwaway `qa-b1659c1b-<run>` tenant approved by `assertTestTenant`; `afterAll` deletes exactly the rows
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
import { afterCommit, PrismaService } from "../prisma/prisma.service";
import { stockSaves } from "./line-stock-record";
import { TenantContextService } from "../tenant/tenant-context.service";
import { EncryptionService } from "../common/encryption.service";
import { SystemConfigService } from "../system-config/system-config.service";
import { OrdersService } from "./orders.service";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { InvoicesService } from "../invoices/invoices.service";
import { writeOffInvoice } from "../invoices/invoice-write-off";
import { UpdateFromOrderService } from "../invoices/update-from-order";
import { EditDryRun } from "./edit-overpay-judge";
import { NumberingService } from "../import/numbering.service";
import { NSF_FEE_DESCRIPTION_PREFIX } from "@routeflow/pricing";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

/** An order line: a catalog product unless `custom` names a free-text line. 10.00 each. */
type Line = { qty: number; invoicedQty: number; delivered?: number; custom?: string };
/** An invoice line: billing order line `line` (linked, or unlinked when `linked` is false), or a hand-added fee. */
type Item =
  { line: number; qty: number; linked?: boolean; price?: number } | { fee: string; amount: number };
type Inv = { status: "DRAFT" | "SENT"; items: Item[] };

describeDb("B1659 C1b: one request saves the order edit and updates the invoice", () => {
  let pool: Pool;
  let raw: PrismaClient;
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let orders: any;
  let invoicesSvc: any;
  const run = randomUUID().slice(0, 8);
  const slug = assertTestTenant(`qa-b1659c1b-${run}`, "order-edit-with-invoice-update.db.spec.ts");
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

  /** USE_ORDER for every line the sheet says differs (an unlinked line that is not an exact pair stays a DIFFERS row, B1659 PR-B). */
  const useOrderForDiffering = (rows: Array<{ key: string; kind: string }>) =>
    Object.fromEntries(rows.filter((r) => r.kind === "DIFFERS").map((r) => [r.key, "USE_ORDER"]));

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
            }
          : {
              tenantId,
              orderItemId: it.linked === false ? null : lis[it.line].id,
              productId: pids[it.line],
              description: opts.lines[it.line].custom ?? "cola",
              qty: it.qty,
              // `price` keeps an unlinked line from being an EXACT pair, which PR-B relinks on its own (B1659)
              unitPrice: (it.price ?? 10).toFixed(2),
              subtotal: (it.qty * (it.price ?? 10)).toFixed(2),
            },
      );
      const sum = items.reduce((s, it) => s + Number(it.subtotal), 0).toFixed(2);
      invs.push(
        await raw.invoice.create({
          data: {
            tenantId,
            customerId,
            orderId: o.id,
            invoiceNumber: `INV-B1659-${randomUUID().slice(0, 8)}`,
            status: spec.status,
            subtotal: sum,
            total: sum,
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
    const invoices: any = (invoicesSvc = Object.assign(Object.create(InvoicesService.prototype), {
      prisma,
      creditNotes: { settleOrderCreditsInTx: async () => ({ applied: 0, unapplied: 0 }) },
      authority: { can: async () => false },
      sellingRestrictions: { assertLinesSellable: async () => undefined },
      authGuard: {
        assertAuthorizedOrThrow: async () => undefined,
        checkAuthorized: async () => ({ blocked: [] }),
      },
      systemConfig,
      entitlements: { hasFlag: async () => false },
      messaging: { notify: async () => [] },
      gateway: { emitInvoiceUpdated: jest.fn(), emitOrderStatusChanged: jest.fn() },
      ledger: anyMethod,
      commissionEngine: { syncInvoiceCommissionSafe: async () => undefined },
      logger: new Logger("b1659c1b-invoices"),
    }));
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
      fromOrder: new UpdateFromOrderService(prisma, invoices),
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

  // --- fixtures and helpers of this spec ---------------------------------------------------------------------------

  /** The A-1 prod shape: 6 of line 0 billed, line 1's 4 billed by an UNLINKED line, so a plain staff edit is refused. */
  const a1 = (status = "OUT_FOR_DELIVERY") =>
    fixture({
      status,
      lines: [
        { qty: 6, invoicedQty: 6, delivered: status === "DELIVERED" ? 6 : 0 },
        { qty: 4, invoicedQty: 0, delivered: status === "DELIVERED" ? 4 : 0 },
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
  type Fx = Awaited<ReturnType<typeof a1>>;
  /** The edit both a refused staff save and its confirm send: one new product line of 5. */
  const add = (f: Fx) => ({ replaceAll: false, items: [{ productId: f.extraProductId, qty: 5 }] });
  const block = (f: Fx, p: any, over: Record<string, unknown> = {}) => ({
    invoiceId: f.invs[0].id,
    choices: {},
    expectedUpdatedAt: p.updatedAt,
    expectedNewTotal: p.newInvoiceTotal,
    expectedOrderTotal: p.orderTotalAfter,
    ...over,
  });
  /** Everything an edit could write, plus the stock movements of this run. */
  const full = async (orderId: string) => ({
    ...(await snapshot(orderId)),
    stock: await raw.stockMovement.count({ where: { productId: { in: productIds } } }),
  });
  /** The 409/403 body an edit answered with (null when it saved). */
  const bodyOf = (p: Promise<unknown>) =>
    p.then(
      () => null as any,
      (e: any) => ({ status: e?.status ?? null, ...(e?.response ?? { message: e?.message }) }),
    );
  /** The dry run's answer: the service throws `EditDryRun` (the controller turns it into the 200). */
  const dry = (orderId: string, dto: any, who: JwtPayload = operator()) =>
    edit(orderId, dto, who).then(
      () => {
        throw new Error("the dry run saved");
      },
      (e: any) => {
        if (e instanceof EditDryRun) return e.result as any;
        throw e;
      },
    );
  /** The refused staff edit's `invoicePreview`, which the confirm echoes. */
  const refusedPreview = async (f: Fx) => {
    const body = await bodyOf(edit(f.o.id, add(f), operator()));
    expect(body?.code).toBe("ORDER_INVOICES_NEED_REVIEW");
    return body.invoicePreview;
  };
  const spies = () => ({
    resync: jest.spyOn(invoicesSvc, "resyncOrderInvoicesForEdit"),
    reconcile: jest.spyOn(invoicesSvc, "reconcileOrderDraftInvoice"),
    follow: jest.spyOn(invoicesSvc, "followPartialPrices"),
  });
  const emitted = () => [
    ...orders.gateway.emitOrderStatusChanged.mock.calls,
    ...orders.gateway.emitOrderCreated.mock.calls,
  ];

  afterEach(() => jest.restoreAllMocks());

  it("C1-23: a refused STAFF edit carries the plan of the edited lines, and nothing is written", async () => {
    const f = await a1();
    const before = await full(f.o.id);
    const body = await bodyOf(edit(f.o.id, add(f), operator()));
    expect(body).toMatchObject({ status: 409, code: "ORDER_INVOICES_NEED_REVIEW" });
    expect(body.invoicePreview).toMatchObject({
      invoiceId: f.invs[0].id,
      refusal: null,
      newInvoiceTotal: 150,
      orderTotalAfter: 150,
      outOfStep: true, // lens-1207: the sheet reads the server's in-step verdict
    });
    expect(body.invoicePreview.rows.filter((r: any) => r.kind === "WILL_ADD")).toHaveLength(1);
    expect(await full(f.o.id)).toEqual(before);
  }, 60_000);

  it("C1-26: a DRIVER's refusal carries no preview", async () => {
    const f = await fixture({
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
    const before = await full(f.o.id);
    const body = await bodyOf(edit(f.o.id, add(f), driver()));
    expect(body).toMatchObject({ status: 409, code: "ORDER_INVOICES_NEED_REVIEW" });
    expect(body.invoicePreview).toBeUndefined();
    expect(await full(f.o.id)).toEqual(before);
  }, 60_000);

  it("C1-19/C1-24: the confirm with the refusal's figures saves the edit AND the invoice in one request", async () => {
    const f = await a1();
    const p = await refusedPreview(f);
    const s = spies();
    const revisionsBefore = (await snapshot(f.o.id)).revisions;
    const res = await outcome(edit(f.o.id, { ...add(f), invoiceUpdate: block(f, p) }, operator()));
    expect(res).toEqual(saved);
    const now = await snapshot(f.o.id);
    const added = now.lines.find((l) => l.productId === f.extraProductId)!;
    const onDraft = now.items.find((i) => i.orderItemId === added.id);
    expect({
      order: Number(now.order.total),
      invoice: Number(now.invoices[0].total),
      status: now.invoices[0].status,
      added: Number(added.qty),
      invoicedQty: Number(added.invoicedQty),
      linked: Boolean(onDraft),
      unlinkedLeft: now.items.filter((i) => !i.orderItemId).length,
      revisions: now.revisions - revisionsBefore,
    }).toEqual({
      order: 150,
      invoice: 150,
      status: "DRAFT",
      added: 5,
      invoicedQty: 5,
      linked: true,
      unlinkedLeft: 0,
      revisions: 1,
    });
    // restatedInTx: the post-commit resync and the price follow never ran
    expect(s.resync).not.toHaveBeenCalled();
    expect(s.reconcile).not.toHaveBeenCalled();
    expect(s.follow).not.toHaveBeenCalled();
  }, 60_000);

  it("C1-20: a stale total, a missing choice and a payment row each refuse and write nothing", async () => {
    const f = await a1();
    const p = await refusedPreview(f);
    const before = await full(f.o.id);
    const stale = await bodyOf(
      edit(f.o.id, { ...add(f), invoiceUpdate: block(f, p, { expectedNewTotal: 149 }) }),
    );
    expect(stale).toMatchObject({ status: 409, code: "UPDATE_FROM_ORDER_STALE" });
    expect(await full(f.o.id)).toEqual(before);

    // a DIFFERS row needs a choice: the order line 0 grows to 12 while the draft bills 10
    const g = await fixture({
      status: "OUT_FOR_DELIVERY",
      lines: [{ qty: 10, invoicedQty: 10 }],
      invoices: [{ status: "DRAFT", items: [{ line: 0, qty: 10 }] }],
    });
    const grow = {
      replaceAll: false,
      items: [{ id: g.lis[0].id, productId: g.lis[0].productId, qty: 12 }],
    };
    const gBefore = await full(g.o.id);
    const missing = await bodyOf(
      edit(g.o.id, {
        ...grow,
        invoiceUpdate: {
          invoiceId: g.invs[0].id,
          choices: {},
          expectedUpdatedAt: new Date().toISOString(),
          expectedNewTotal: 120,
          expectedOrderTotal: 120,
        },
      }),
    );
    expect(missing).toMatchObject({ status: 409, code: "UPDATE_FROM_ORDER_CHOICE_MISSING" });
    expect(await full(g.o.id)).toEqual(gBefore);

    // a payment row on the draft refuses the combined write
    await raw.invoicePayment.create({
      data: { tenantId, invoiceId: f.invs[0].id, amount: 10, method: "CASH" } as any,
    });
    const paidBefore = await full(f.o.id);
    const paid = await bodyOf(edit(f.o.id, { ...add(f), invoiceUpdate: block(f, p) }));
    expect(paid).toMatchObject({ status: 409, code: "UPDATE_FROM_ORDER_NOT_ALLOWED" });
    expect(await full(f.o.id)).toEqual(paidBefore);
  }, 90_000);

  it("C1-21: another order's invoice is refused; a driver or buyer sending invoiceUpdate gets 403", async () => {
    const f = await a1();
    const other = await a1();
    const p = await refusedPreview(f);
    const before = await full(f.o.id);
    const foreign = await bodyOf(
      edit(f.o.id, { ...add(f), invoiceUpdate: block(f, p, { invoiceId: other.invs[0].id }) }),
    );
    expect(foreign).toMatchObject({ status: 409, code: "UPDATE_FROM_ORDER_NOT_ALLOWED" });
    const withBlock = { ...add(f), invoiceUpdate: block(f, p) };
    expect(await bodyOf(edit(f.o.id, withBlock, driver()))).toMatchObject({ status: 403 });
    expect(await full(f.o.id)).toEqual(before);
    // a buyer may edit an order that has not left (the status gate answers first on a dispatched one)
    const open = await fixture({
      status: "PENDING",
      lines: [{ qty: 6, invoicedQty: 6 }],
      invoices: [{ status: "DRAFT", items: [{ line: 0, qty: 6 }] }],
    });
    const openBefore = await full(open.o.id);
    const buyer = principal("CUSTOMER", userIds[userIds.length - 1]);
    const buyerBody = await bodyOf(
      edit(
        open.o.id,
        {
          replaceAll: true,
          items: [
            { productId: open.lis[0].productId, qty: 6 },
            { productId: open.extraProductId, qty: 1 },
          ],
          invoiceUpdate: block(open, {
            updatedAt: new Date().toISOString(),
            newInvoiceTotal: 70,
            orderTotalAfter: 70,
          }),
        },
        buyer,
      ),
    );
    expect(buyerBody).toMatchObject({ status: 403 });
    expect(await full(open.o.id)).toEqual(openBefore);
  }, 60_000);

  it("C1-25: a change between the refusal and the confirm is a 409 STALE with a FRESH preview, nothing written", async () => {
    const f = await a1();
    const p = await refusedPreview(f);
    await raw.invoice.update({ where: { id: f.invs[0].id }, data: { updatedAt: new Date() } });
    const before = await full(f.o.id);
    const body = await bodyOf(edit(f.o.id, { ...add(f), invoiceUpdate: block(f, p) }));
    expect(body).toMatchObject({ status: 409, code: "UPDATE_FROM_ORDER_STALE" });
    expect(body.invoicePreview.updatedAt).not.toBe(p.updatedAt);
    expect(body.invoicePreview).toMatchObject({ newInvoiceTotal: 150, orderTotalAfter: 150 });
    expect(await full(f.o.id)).toEqual(before);
  }, 60_000);

  it("C1-27: a dry run answers with the preview and writes, emits and consumes nothing", async () => {
    const f = await a1();
    const before = await full(f.o.id);
    const s = spies();
    const out = await dry(f.o.id, {
      ...add(f),
      invoiceUpdate: { invoiceId: f.invs[0].id, choices: {}, dryRun: true },
    });
    expect(out).toMatchObject({
      dryRun: true,
      wouldRefuse: null,
      invoicePreview: { newInvoiceTotal: 150, orderTotalAfter: 150 },
    });
    expect(await full(f.o.id)).toEqual(before); // rows, revisions, stock: all unchanged
    expect(emitted()).toEqual([]);
    expect(s.resync).not.toHaveBeenCalled();
    expect(
      await raw.auditLog.count({ where: { tenantId, entityId: { in: [f.o.id, f.invs[0].id] } } }),
    ).toBe(0);
  }, 60_000);

  it("W-3345: the preview is no save for the stock comparison; the confirm after it is one", async () => {
    const f = await a1();
    const seen: string[] = [];
    stockSaves.note = (one) => afterCommit.getStore()!.push(() => void seen.push(one.order.id));
    try {
      const invoiceUpdate = { invoiceId: f.invs[0].id, choices: {}, dryRun: true };
      const out = await dry(f.o.id, { ...add(f), invoiceUpdate });
      expect(seen).toEqual([]);
      const confirm = block(f, out.invoicePreview);
      expect(await outcome(edit(f.o.id, { ...add(f), invoiceUpdate: confirm }))).toEqual(saved);
      await new Promise((r) => setTimeout(r, 0));
      expect(seen).toEqual([f.o.id]);
    } finally {
      stockSaves.note = undefined;
    }
  }, 60_000);

  it("C1-27b: a dry run with an inline return reserves no credit memo number", async () => {
    const f = await a1();
    const numbering = new NumberingService(prisma);
    const counter = () =>
      raw.numberingSequence.findMany({
        where: { tenantId, docType: "CREDIT_NOTE" as any },
        select: { year: true, nextNumber: true },
        orderBy: { year: "asc" },
      });
    const creditNotes = () => raw.creditNote.count({ where: { tenantId } });
    const reserve = jest.fn(() => numbering.reserveNext("CREDIT_NOTE", { year: 2026, tenantId }));
    const stub = {
      assertInlineReturnAllowed: async () => undefined,
      preflightCapture: async () => 10, // a priced return: the number would be reserved on a real save
      lockCustomerInTx: async () => undefined,
      reserveCreditNoteNumber: reserve,
    };
    const prev = orders.inlineReturns;
    orders.inlineReturns = stub;
    try {
      const before = { counter: await counter(), credits: await creditNotes() };
      const out = await dry(f.o.id, {
        ...add(f),
        inlineReturn: { returnKey: `rk-${run}`, items: [] },
        invoiceUpdate: { invoiceId: f.invs[0].id, choices: {}, dryRun: true },
      });
      expect(out).toMatchObject({ dryRun: true, wouldRefuse: null });
      expect(reserve).not.toHaveBeenCalled();
      expect({ counter: await counter(), credits: await creditNotes() }).toEqual(before);
    } finally {
      orders.inlineReturns = prev;
    }
  }, 60_000);

  it("C1-31: TENANT_ADMIN correction on an out-of-step order: refusal, dry run, then the confirm writes the dry run's figures", async () => {
    const f = await fixture({
      status: "CONFIRMED",
      lines: [
        { qty: 6, invoicedQty: 0, delivered: 6 },
        { qty: 4, invoicedQty: 0, delivered: 4 },
      ],
      invoices: [
        {
          status: "DRAFT",
          items: [
            { line: 0, qty: 6 },
            // PR-B relinks an exact pair under the lock, so this unlinked line disagrees on price (12.00 not 10.00)
            { line: 1, qty: 4, linked: false, price: 12 },
          ],
        },
      ],
    });
    const fix = { replaceAll: false, items: [{ id: f.lis[0].id, qty: 4, correctDelivered: true }] };
    // refusal (the correction restates the invoice in the edit tx, which cannot reach the unlinked line)
    const refusal = await bodyOf(edit(f.o.id, fix, admin()));
    expect(refusal).toMatchObject({ status: 409, code: "ORDER_INVOICES_NEED_REVIEW" });
    const differs = refusal.invoicePreview.rows.filter((r: any) => r.kind === "DIFFERS");
    expect(differs).toHaveLength(2); // the edited line, and the unlinked line that disagrees on price
    const choices = useOrderForDiffering(refusal.invoicePreview.rows);
    const iu = (over: Record<string, unknown>) => ({
      invoiceUpdate: { invoiceId: f.invs[0].id, choices, ...over },
    });
    // dry run with the choice: writes nothing, and its figures are what the confirm must write
    const before = await full(f.o.id);
    const out = await dry(f.o.id, { ...fix, ...iu({ dryRun: true }) }, admin());
    expect(out).toMatchObject({ dryRun: true, wouldRefuse: null });
    expect(await full(f.o.id)).toEqual(before);
    const p = out.invoicePreview;
    expect(p.newInvoiceTotal).toBe(80);
    expect(p.orderTotalAfter).toBe(80);
    // confirm with the dry run's figures: restateInvoices runs AFTER the builder, on the same tx
    const res = await outcome(edit(f.o.id, { ...fix, ...iu(block(f, p, { choices })) }, admin()));
    expect(res).toEqual(saved);
    expect(Number(await money(f.invs[0].id))).toBe(p.newInvoiceTotal);
    expect(Number(await orderTotal(f.o.id))).toBe(p.orderTotalAfter);
    const wrote = (await raw.invoiceItem.findMany({ where: { invoiceId: f.invs[0].id } }))
      .map((it) => ({
        description: it.description,
        qty: Number(it.qty),
        subtotal: Number(it.subtotal),
      }))
      .sort((x, y) => x.description.localeCompare(y.description));
    const previewed = p.rows
      .map((r: any) => {
        const side = r.kind === "DIFFERS" && r.choice === "USE_ORDER" ? r.order : r.invoice;
        return { description: r.description, qty: side.qty, subtotal: side.subtotal };
      })
      .sort((x: any, y: any) => x.description.localeCompare(y.description));
    // the CORRECT entry itself ran: the delivered column came down with the quantity
    expect(
      Number((await raw.orderItem.findUniqueOrThrow({ where: { id: f.lis[0].id } })).deliveredQty),
    ).toBe(4);
    expect(wrote).toEqual(previewed);
    expect(wrote.reduce((t, l) => t + l.subtotal, 0)).toBe(p.newInvoiceTotal);
  }, 60_000);

  it("C1-28: a mixed choice set: the dry run's totals are what the confirm writes", async () => {
    // line 0 grows 10 -> 12 (DIFFERS, needs a choice), line 1 stays, and a new line of 3 joins (WILL_ADD)
    const f = await fixture({
      status: "OUT_FOR_DELIVERY",
      lines: [
        { qty: 10, invoicedQty: 10 },
        { qty: 4, invoicedQty: 4 },
      ],
      invoices: [
        {
          status: "DRAFT",
          items: [
            { line: 0, qty: 10 },
            { line: 1, qty: 4 },
          ],
        },
      ],
    });
    const dto = {
      replaceAll: false,
      items: [
        { id: f.lis[0].id, productId: f.lis[0].productId, qty: 12 },
        { productId: f.extraProductId, qty: 3 },
      ],
    };
    // the row key of the grown line comes from a refusal-free dry run with no choice
    const first = await dry(f.o.id, {
      ...dto,
      invoiceUpdate: { invoiceId: f.invs[0].id, choices: {}, dryRun: true },
    });
    expect(first.wouldRefuse).toBe("UPDATE_FROM_ORDER_CHOICE_MISSING");
    const differs = first.invoicePreview.rows.find((r: any) => r.kind === "DIFFERS");
    const choices = { [differs.key]: "USE_ORDER" };
    const second = await dry(f.o.id, {
      ...dto,
      invoiceUpdate: { invoiceId: f.invs[0].id, choices, dryRun: true },
    });
    expect(second.wouldRefuse).toBeNull();
    expect(second.invoicePreview).toMatchObject({ newInvoiceTotal: 190, orderTotalAfter: 190 });
    const p = second.invoicePreview;
    const res = await outcome(
      edit(f.o.id, {
        ...dto,
        invoiceUpdate: {
          invoiceId: f.invs[0].id,
          choices,
          expectedUpdatedAt: p.updatedAt,
          expectedNewTotal: p.newInvoiceTotal,
          expectedOrderTotal: p.orderTotalAfter,
        },
      }),
    );
    expect(res).toEqual(saved);
    expect({ invoice: await money(f.invs[0].id), order: await orderTotal(f.o.id) }).toEqual({
      invoice: "190.00",
      order: "190.00",
    });
  }, 90_000);

  it("C1-29: a driver's dryRun is refused", async () => {
    const f = await fixture({
      status: "OUT_FOR_DELIVERY",
      onRun: true,
      lines: [{ qty: 6, invoicedQty: 6 }],
      invoices: [{ status: "DRAFT", items: [{ line: 0, qty: 6 }] }],
    });
    const before = await full(f.o.id);
    const body = await bodyOf(
      edit(
        f.o.id,
        {
          replaceAll: false,
          items: [{ productId: f.extraProductId, qty: 1 }],
          invoiceUpdate: { invoiceId: f.invs[0].id, choices: {}, dryRun: true },
        },
        driver(),
      ),
    );
    expect(body).toMatchObject({ status: 403 });
    expect(await full(f.o.id)).toEqual(before);
  }, 60_000);

  it("C1-30: the dry run reports wouldRefuse while a choice is missing", async () => {
    const g = await fixture({
      status: "OUT_FOR_DELIVERY",
      lines: [{ qty: 10, invoicedQty: 10 }],
      invoices: [{ status: "DRAFT", items: [{ line: 0, qty: 10 }] }],
    });
    const out = await dry(g.o.id, {
      replaceAll: false,
      items: [{ id: g.lis[0].id, productId: g.lis[0].productId, qty: 12 }],
      invoiceUpdate: { invoiceId: g.invs[0].id, choices: {}, dryRun: true },
    });
    expect(out.wouldRefuse).toBe("UPDATE_FROM_ORDER_CHOICE_MISSING");
    expect(out.invoicePreview.rows.some((r: any) => r.kind === "DIFFERS")).toBe(true);
  }, 60_000);

  it("C1-8 pin: the NSF line stays byte-identical through the combined write", async () => {
    const f = await fixture({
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
            { fee: `${NSF_FEE_DESCRIPTION_PREFIX} #1`, amount: 25 },
          ],
        },
      ],
    });
    await raw.invoiceItem.updateMany({
      where: { invoiceId: f.invs[0].id, description: { startsWith: NSF_FEE_DESCRIPTION_PREFIX } },
      data: { systemKind: "NSF_FEE" as any },
    });
    const nsf = () =>
      raw.invoiceItem.findMany({
        where: { invoiceId: f.invs[0].id, description: { startsWith: NSF_FEE_DESCRIPTION_PREFIX } },
      });
    // every column but the display `position` (a rewrite renumbers it) and `updatedAt`
    const keep = async () =>
      (await nsf()).map(({ position: _p, updatedAt: _u, ...rest }: any) => rest);
    const before = await keep();
    expect(before).toHaveLength(1);
    const p = await refusedPreview(f);
    expect(await outcome(edit(f.o.id, { ...add(f), invoiceUpdate: block(f, p) }))).toEqual(saved);
    expect(await keep()).toEqual(before);
  }, 60_000);

  it("SR-4 (3): the combined write and a concurrent invoice-edit save: no deadlock, the later reads the earlier", async () => {
    const f = await a1("DELIVERED"); // an undelivered order mirrors its draft: no editor save
    const p = await refusedPreview(f);
    const rows = await raw.invoiceItem.findMany({ where: { invoiceId: f.invs[0].id } });
    const items = rows.map((r) => ({
      id: r.id,
      productId: r.productId ?? undefined,
      orderItemId: r.orderItemId ?? undefined,
      description: r.description,
      qty: Number(r.qty),
      unitPrice: Number(r.unitPrice),
      taxRate: Number(r.taxRate),
    }));
    const [a, b] = await Promise.allSettled([
      edit(f.o.id, { ...add(f), invoiceUpdate: block(f, p) }),
      tenantCtx.run(tenantId, () =>
        invoicesSvc.update(f.invs[0].id, { items, expectedUpdatedAt: p.updatedAt } as any),
      ),
    ]);
    for (const r of [a, b]) {
      if (r.status !== "rejected") continue;
      const e: any = r.reason;
      // a clean conflict (409 STALE, or the retryable 503), never a deadlock (40P01) or a timeout
      const st = e?.status ?? e?.getStatus?.();
      expect([409, 503].includes(st) ? "clean" : { st, why: e?.response ?? e?.message }).toBe(
        "clean",
      );
      expect(String(e?.code ?? e?.message ?? "")).not.toMatch(/40P01|deadlock/i);
    }
    const now = await snapshot(f.o.id);
    const sum = now.items.reduce((t, it) => t + Number(it.subtotal), 0);
    expect(Number(now.invoices[0].total)).toBeCloseTo(sum, 2);
    if (a.status === "fulfilled") expect(Number(now.order.total)).toBe(150);
  }, 90_000);

  // --- lens-1456: the sheet's flag is D's one predicate (findOutOfStepOrders), not A's narrow remainder-only rule ---

  /** r2-a's beta: Chips 4 and Mints 2, Mints hand-added as an UNLINKED product line on the DRAFT (C1's pairing filled invoicedQty). */
  const mintsDraft = () =>
    fixture({
      status: "DELIVERED",
      lines: [
        { qty: 4, invoicedQty: 4, delivered: 4 },
        { qty: 2, invoicedQty: 2, delivered: 2 },
      ],
      invoices: [
        {
          status: "DRAFT",
          items: [
            { line: 0, qty: 4 },
            // PR-B relinks an exact pair under the lock, so Mints disagrees on price (12.00 not 10.00)
            { line: 1, qty: 2, linked: false, price: 12 },
          ],
        },
      ],
    });
  const sheet = (f: Fx, choices: Record<string, string> = {}) =>
    tenantCtx.run(tenantId, () => (orders as any).fromOrder.preview(f.invs[0].id, choices));

  it("U-1: a hand-added product line for an order line: the preview offers Update, the apply links it, the edit then saves", async () => {
    const f = await mintsDraft();
    const refused = await bodyOf(edit(f.o.id, add(f), operator()));
    expect(refused).toMatchObject({ status: 409, code: "ORDER_INVOICES_NEED_REVIEW" });
    const p = await sheet(f);
    // Wrong value on master: outOfStep false (A's narrow rule sees no remainder), so the sheet said "already matches"
    expect(p.outOfStep).toBe(true);
    // the total the user confirms is the one the choices produce
    const choices = useOrderForDiffering(p.rows);
    const chosen = await sheet(f, choices);
    const done = await tenantCtx.run(tenantId, () =>
      (orders as any).fromOrder.apply(
        f.invs[0].id,
        {
          choices,
          expectedUpdatedAt: chosen.updatedAt,
          expectedNewTotal: chosen.newInvoiceTotal,
          expectedOrderTotal: chosen.orderTotalAfter,
        },
        null,
      ),
    );
    expect(done).toBeTruthy();
    const mints = await raw.invoiceItem.findFirstOrThrow({
      where: { invoiceId: f.invs[0].id, qty: 2 },
    });
    expect(mints.orderItemId).toBe(f.lis[1].id);
    expect((await sheet(f)).outOfStep).toBe(false);
    expect(await outcome(edit(f.o.id, add(f), operator()))).toEqual(saved);
    const inv = await raw.invoice.findUniqueOrThrow({ where: { id: f.invs[0].id } });
    expect(inv.status).toBe("DRAFT");
    expect(await money(f.invs[0].id)).toBe(await orderTotal(f.o.id));
  }, 90_000);

  it("U-2 guard: a linked in-step DRAFT and a 6-of-10 partial both read outOfStep false", async () => {
    const linked = await fixture({
      status: "DELIVERED",
      lines: [{ qty: 4, invoicedQty: 4, delivered: 4 }],
      invoices: [{ status: "DRAFT", items: [{ line: 0, qty: 4 }] }],
    });
    expect((await sheet(linked)).outOfStep).toBe(false);
    const partial = await fixture({
      status: "OUT_FOR_DELIVERY",
      lines: [{ qty: 10, invoicedQty: 6 }],
      invoices: [{ status: "DRAFT", items: [{ line: 0, qty: 6 }] }],
    });
    expect((await sheet(partial)).outOfStep).toBe(false);
  }, 60_000);

  it("U-3 guard (the PR-K boundary): a DRAFT whose only extra line is a hand-added fee reads outOfStep false", async () => {
    const f = await fixture({
      status: "DELIVERED",
      lines: [{ qty: 4, invoicedQty: 4, delivered: 4 }],
      invoices: [
        {
          status: "DRAFT",
          items: [
            { line: 0, qty: 4 },
            { fee: "Delivery fee", amount: 15 },
          ],
        },
      ],
    });
    expect((await sheet(f)).outOfStep).toBe(false);
  }, 60_000);

  // --- lens-1636: the refusal names the ONE next step that exists (refusalNextStep) ---

  const CHANGE = "CHANGE_INVOICE";
  const UPDATE = "UPDATE_FROM_ORDER";
  const staffChangeCopy =
    "Not saved. Changes to this order can't reach its invoices. Make the change on the invoice itself.";
  /** pc-6's shape: one line of 4 billed 2 + 2 by two live invoices (a line two invoices bill: SHARED_LINE). */
  const split = (second: "SENT" | "DRAFT") =>
    fixture({
      status: "DELIVERED",
      lines: [{ qty: 4, invoicedQty: 4, delivered: 4 }],
      invoices: [
        { status: second === "SENT" ? "SENT" : "DRAFT", items: [{ line: 0, qty: 2 }] },
        { status: "DRAFT", items: [{ line: 0, qty: 2 }] },
      ],
    });
  const applyOf = (f: Fx, p: any, choices: Record<string, string> = {}) =>
    tenantCtx.run(tenantId, () =>
      (orders as any).fromOrder.apply(
        f.invs[f.invs.length - 1].id,
        {
          choices,
          expectedUpdatedAt: p.updatedAt,
          expectedNewTotal: p.newInvoiceTotal,
          expectedOrderTotal: p.orderTotalAfter,
        },
        null,
      ),
    );

  it.each(["SENT", "DRAFT"] as const)(
    "N-1: a SHARED_LINE refusal (2+2 split, %s + DRAFT) names CHANGE_INVOICE, with the invoice-editor words and no plan",
    async (second) => {
      const f = await split(second);
      const before = await snapshot(f.o.id);
      const body = await bodyOf(edit(f.o.id, add(f), operator()));
      // Wrong value on master: no nextStep, the "update it from the order" sentence, and an invoicePreview attached.
      expect({
        status: body?.status,
        reason: body?.reason,
        nextStep: body?.nextStep,
        message: body?.message,
        hasPlan: body?.invoicePreview !== undefined,
      }).toEqual({
        status: 409,
        reason: "SHARED_LINE",
        nextStep: CHANGE,
        message: staffChangeCopy,
        hasPlan: false,
      });
      expect(await snapshot(f.o.id)).toEqual(before);
    },
    60_000,
  );

  it("N-2 guard: on the 2+2 SENT + DRAFT shape an invoice-editor save of the DRAFT creates the order line (the way out exists)", async () => {
    const f = await split("SENT");
    const draft = f.invs[1];
    const rows = await raw.invoiceItem.findMany({ where: { invoiceId: draft.id } });
    const items = [
      ...rows.map((r) => ({
        id: r.id,
        productId: r.productId ?? undefined,
        orderItemId: r.orderItemId ?? undefined,
        description: r.description,
        qty: Number(r.qty),
        unitPrice: Number(r.unitPrice),
        taxRate: Number(r.taxRate),
      })),
      { productId: f.extraProductId, description: "extra", qty: 5, unitPrice: 10, taxRate: 0 },
    ];
    const updatedAt = (await raw.invoice.findUniqueOrThrow({ where: { id: draft.id } })).updatedAt;
    await tenantCtx.run(tenantId, () =>
      invoicesSvc.update(draft.id, { items, expectedUpdatedAt: updatedAt.toISOString() } as any),
    );
    const made = await raw.orderItem.findFirst({
      where: { orderId: f.o.id, productId: f.extraProductId },
    });
    expect(made ? Number(made.qty) : null).toBe(5);
  }, 90_000);

  it("N-3a: U-1's shape (a hand-added product line on a DRAFT) names UPDATE_FROM_ORDER with a plan; the sheet agrees, the apply runs, the edit saves", async () => {
    const f = await mintsDraft();
    const body = await bodyOf(edit(f.o.id, add(f), operator()));
    expect({ nextStep: body?.nextStep, reason: body?.reason, invoiceId: body?.invoiceId }).toEqual({
      nextStep: UPDATE,
      reason: "UNLINKED_LINE",
      invoiceId: f.invs[0].id,
    });
    expect(body.invoicePreview?.outOfStep).toBe(true);
    const p = await sheet(f);
    expect(p.outOfStep).toBe(true);
    const choices = useOrderForDiffering(p.rows);
    await applyOf(f, await sheet(f, choices), choices);
    expect(await outcome(edit(f.o.id, add(f), operator()))).toEqual(saved);
  }, 90_000);

  it("N-3b: a drifted counter beside a DRAFT is COUNT_MISMATCH naming UPDATE_FROM_ORDER at that DRAFT; the sheet agrees, the apply runs, the edit saves", async () => {
    const f = await fixture({
      status: "OUT_FOR_DELIVERY",
      lines: [{ qty: 10, invoicedQty: 6 }],
      invoices: [{ status: "DRAFT", items: [{ line: 0, qty: 4 }] }],
    });
    const body = await bodyOf(edit(f.o.id, add(f), operator()));
    expect({ nextStep: body?.nextStep, reason: body?.reason, invoiceId: body?.invoiceId }).toEqual({
      nextStep: UPDATE,
      reason: "COUNT_MISMATCH",
      invoiceId: f.invs[0].id,
    });
    const choices = Object.fromEntries(
      body.invoicePreview.rows
        .filter((r: any) => r.kind === "DIFFERS")
        .map((r: any) => [r.key, "USE_ORDER"]),
    );
    const p = await sheet(f, choices);
    expect(p.outOfStep).toBe(true);
    await applyOf(f, p, choices);
    expect(await outcome(edit(f.o.id, add(f), operator()))).toEqual(saved);
  }, 90_000);
});
