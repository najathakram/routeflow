/**
 * W-2783 (decision 2026-12-22): "Update from order" saved with an order edit writes what the sheet showed, on EVERY
 * invoice of the sale. The order of work inside the save: judge on the stored rows, restate the other live invoices from
 * the typed order, write the sheet's draft with the picked choices, bring the order in line, and nothing rewrites after.
 * The dry run takes the same steps, so preview = save. Real Postgres, real OrdersService, InvoicesService and
 * UpdateFromOrderService, through the staff door (`updateOrderItems` with `invoiceUpdate`).
 * Collected only by jest.db.config.js. SAFETY: one throwaway `qa-w2783-<run>` tenant approved by `assertTestTenant`;
 * `afterAll` deletes exactly that tenant's rows. Dummy data only.
 */
jest.mock("../notifications/notifications.service", () => ({
  NotificationsService: jest.fn().mockImplementation(() => ({})),
}));
import { randomUUID } from "crypto";
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { Pool } from "pg";
import { Logger } from "@nestjs/common";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { InvoicesService } from "../invoices/invoices.service";
import { UpdateFromOrderService } from "../invoices/update-from-order";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { OrdersService } from "./orders.service";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

type Bill = { line: number; qty: number; linked?: boolean } | { fee: string; amount: number };
type Inv = {
  status?: "DRAFT" | "SENT" | "PARTIAL" | "PAID";
  items: Bill[];
  shippingFee?: number;
  discount?: number;
  paid?: number;
  /** A live credit memo: on this order line's invoice row, or made on the invoice with no line. */
  memo?: { amount: number; qty?: number; line?: number };
};
type Shape = {
  status?: string;
  /** Quantities of the order's lines, 10.00 each. */
  lines: number[];
  invoices: Inv[];
  /** Percent. */
  tax?: number;
  shippingFee?: number;
  discount?: number;
};

const A = 0;
const B = 1;
const cents = (n: unknown) => Math.round(Number(n) * 100) / 100;

describeDb("W-2783: Update from order keeps every invoice of the sale right", () => {
  let pool: Pool;
  let raw: PrismaClient;
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let orders: any;
  let setting = "unset"; // the invoice-first setting the order door reads
  let taxSetting: string | null = null;
  const run = randomUUID().slice(0, 8);
  const slug = assertTestTenant(`qa-w2783-${run}`, "update-from-order-siblings.db.spec.ts");
  let tenantId = "";
  let customerId = "";
  let admin: JwtPayload;
  let seq = 0;

  beforeAll(async () => {
    pool = new Pool({ connectionString: requireLocalDatabaseUrl() });
    raw = new PrismaClient({ adapter: new PrismaPg(pool) });
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();
    const anyMethod = new Proxy(
      {},
      { get: (_t, prop) => (prop === "then" || typeof prop === "symbol" ? undefined : jest.fn()) },
    );
    const systemConfig = { get: async () => taxSetting, getAll: async () => ({}) };
    const creditNotes = {
      settleOrderCreditsInTx: async () => ({ applied: 0, unapplied: 0 }),
      previewOrderCreditRelease: async () => [],
      releaseOrderCreditsInTx: async () => undefined,
    };
    const invoicesService: any = Object.assign(Object.create(InvoicesService.prototype), {
      prisma,
      creditNotes,
      authority: { can: async () => false },
      sellingRestrictions: { assertLinesSellable: async () => undefined },
      authGuard: {
        assertAuthorizedOrThrow: async () => undefined,
        checkAuthorized: async () => ({ blocked: [] }),
      },
      systemConfig,
      entitlements: { hasFlag: async () => false },
      messaging: { notify: async () => [] },
      gateway: anyMethod,
      ledger: anyMethod,
      commissionEngine: { syncInvoiceCommissionSafe: async () => undefined },
      logger: new Logger("w2783-invoices"),
    });
    orders = Object.assign(Object.create(OrdersService.prototype), {
      prisma,
      gateway: anyMethod,
      systemConfig,
      entitlements: { hasFlag: async () => true },
      sellingRestrictions: {
        getPolicy: async () => ({ enabled: false, addressPrecedence: "BILLING_FIRST" }),
        assertLinesSellable: async () => undefined,
      },
      authGuard: { assertAuthorizedOrThrow: async () => undefined },
      promotionsService: { activeForCatalog: async () => [] },
      tenantCtx,
      fromOrder: new UpdateFromOrderService(prisma, invoicesService),
      invoicesService,
      logger: new Logger("w2783-orders"),
      inlineReturns: {},
      creditNotes,
      notifications: {
        sendToCustomer: jest.fn().mockResolvedValue(undefined),
        sendToUser: jest.fn().mockResolvedValue(1),
      },
      messaging: { notifyEvent: jest.fn().mockResolvedValue(undefined) },
      oversellReader: { read: async () => false },
      featureConfig: { getEffectiveMode: async () => setting },
    });
    tenantId = (await raw.tenant.create({ data: { slug, name: `w2783 ${slug}` } })).id;
    const user = (tag: string, role: string) =>
      raw.user.create({
        data: {
          email: `${tag}-${run}@example.test`,
          username: `${tag}-${run}`,
          role: role as any,
          tenantId,
        } as any,
      });
    const sub = (await user("a", "TENANT_ADMIN")).id;
    admin = {
      sub,
      username: `a-${run}`,
      role: "TENANT_ADMIN",
      status: "ACTIVE",
      forcePasswordChange: false,
      tenantId,
      tenantSlug: slug,
    } as JwtPayload;
    const buyer = await user("c", "CUSTOMER");
    customerId = (
      await raw.customer.create({
        data: { userId: buyer.id, businessName: "Acme Retail", contactName: "Tester", tenantId },
      })
    ).id;
  }, 120_000);

  beforeEach(() => {
    setting = "unset";
    taxSetting = null;
  });

  afterAll(async () => {
    const w = { where: { tenantId } };
    await raw.auditLog.deleteMany(w);
    await raw.creditNoteItem.deleteMany(w);
    await raw.creditNote.deleteMany(w);
    await raw.deliveryMutation.deleteMany(w);
    await raw.invoicePayment.deleteMany({ where: { invoice: { tenantId } } });
    await raw.invoiceItem.deleteMany(w);
    await raw.invoice.deleteMany(w);
    await raw.orderRevision.deleteMany(w);
    await raw.orderItem.deleteMany(w);
    await raw.order.deleteMany(w);
    await raw.stockMovement.deleteMany(w);
    await raw.product.deleteMany(w);
    await raw.customer.deleteMany(w);
    await raw.user.deleteMany(w);
    await raw.tenant.deleteMany({ where: { id: tenantId } });
    await prisma?.$disconnect();
    await raw?.$disconnect();
    await pool?.end();
  }, 120_000);

  async function sale(s: Shape) {
    const rate = (s.tax ?? 0) / 100;
    taxSetting = s.tax ? String(s.tax) : null;
    const billedOf = (k: number) =>
      s.invoices
        .flatMap((i) => i.items)
        .reduce(
          (n, it) => n + ("line" in it && it.line === k && it.linked !== false ? it.qty : 0),
          0,
        );
    const products = [];
    for (const [k] of s.lines.entries())
      products.push(
        await raw.product.create({
          data: {
            name: `w2783 item ${"ABC"[k]} ${run} ${(seq += 1)}`,
            unit: "ea",
            pricePerUnit: "10.00",
            currentStock: "500",
            tenantId,
          },
        }),
      );
    const subtotal = s.lines.reduce((n, q) => n + q * 10, 0);
    const base = subtotal - (s.discount ?? 0);
    const tax = cents(base * rate);
    const order = await raw.order.create({
      data: {
        customerId,
        tenantId,
        status: (s.status ?? "OUT_FOR_DELIVERY") as any,
        subtotal,
        tax,
        discountAmount: s.discount ?? 0,
        shippingFee: s.shippingFee ?? 0,
        total: cents(base + tax + (s.shippingFee ?? 0)),
      } as any,
    });
    const lines = [];
    for (const [k, qty] of s.lines.entries())
      lines.push(
        await raw.orderItem.create({
          data: {
            tenantId,
            orderId: order.id,
            productId: products[k].id,
            qty,
            position: k,
            invoicedQty: billedOf(k),
            unitPrice: 10,
            subtotal: qty * 10,
          },
        }),
      );
    const invoices = [];
    for (const [n, i] of s.invoices.entries()) {
      const items = i.items.map((it, position) =>
        "fee" in it
          ? {
              tenantId,
              position,
              description: it.fee,
              qty: 1,
              unitPrice: it.amount,
              subtotal: it.amount,
            }
          : {
              tenantId,
              position,
              orderItemId: it.linked === false ? null : lines[it.line].id,
              productId: products[it.line].id,
              description: products[it.line].name,
              qty: it.qty,
              unitPrice: 10,
              subtotal: it.qty * 10,
              taxRate: rate,
            },
      );
      const goods = i.items.reduce((t, it) => t + ("fee" in it ? 0 : it.qty * 10), 0);
      const sum = items.reduce((t, it) => t + it.subtotal, 0);
      const taxAmount = cents((goods - (i.discount ?? 0)) * rate);
      const total = cents(sum - (i.discount ?? 0) + (i.shippingFee ?? 0) + taxAmount);
      const inv = await raw.invoice.create({
        data: {
          tenantId,
          customerId,
          orderId: order.id,
          invoiceNumber: `INV-W2783-${run}-${(seq += 1)}`,
          status: (i.status ?? "DRAFT") as any,
          createdAt: new Date(Date.now() + n), // the first invoice is the oldest
          subtotal: sum,
          taxAmount,
          discount: i.discount ?? 0,
          shippingFee: i.shippingFee ?? 0,
          total,
          items: { create: items } as any,
        },
        include: { items: true },
      });
      if (i.paid)
        await raw.invoicePayment.create({
          data: {
            tenantId,
            invoiceId: inv.id,
            amount: i.paid,
            method: "CASH",
            status: "PAID",
          } as any,
        });
      if (i.memo) {
        const { amount, qty = 1, line } = i.memo;
        await raw.creditNote.create({
          data: {
            tenantId,
            customerId,
            invoiceId: inv.id,
            creditNoteNumber: `CN-W2783-${run}-${(seq += 1)}`,
            amount,
            status: "ISSUED",
            ...(line === undefined
              ? {}
              : {
                  items: {
                    create: [
                      {
                        tenantId,
                        invoiceItemId: inv.items.find((x) => x.orderItemId === lines[line].id)!.id,
                        description: "w2783 memo",
                        qty,
                        unitPrice: cents(amount / qty),
                        amount,
                      },
                    ],
                  },
                }),
          } as any,
        });
      }
      invoices.push(inv);
    }
    return { order, lines, invoices };
  }
  type Sale = Awaited<ReturnType<typeof sale>>;

  /** Every row the save could write, in cents. */
  const state = async (s: Sale) => {
    const invoices = await raw.invoice.findMany({
      where: { id: { in: s.invoices.map((i) => i.id) } },
      include: { items: { orderBy: { position: "asc" } } },
    });
    const order = await raw.order.findUniqueOrThrow({
      where: { id: s.order.id },
      include: { lineItems: { orderBy: { position: "asc" } } },
    });
    return {
      invoices: s.invoices.map((i) => invoices.find((x) => x.id === i.id)!),
      order,
    };
  };
  const totals = async (s: Sale) => {
    const now = await state(s);
    return {
      invoices: now.invoices.map((i) => Number(i.total)),
      order: Number(now.order.total),
      lines: now.order.lineItems.map((l) => [
        Number(l.qty),
        Number(l.unitPrice),
        Number(l.invoicedQty),
      ]),
    };
  };

  const call = (s: Sale, dto: any) =>
    tenantCtx.run(tenantId, () => orders.updateOrderItems(s.order.id, dto, admin));
  const priceOf = (s: Sale, k: number, unitPrice: number, more: object = {}) => ({
    id: s.lines[k].id,
    qty: Number(s.lines[k].qty),
    unitPrice,
    ...more,
  });

  /** The sheet on invoice `on`: its dry run, then the save that confirms what the dry run showed. */
  async function sheet(
    s: Sale,
    on: number,
    items: object[],
    choices: Record<string, string>,
    more: object = {},
  ) {
    const invoiceId = s.invoices[on].id;
    const dto = { replaceAll: false, items, ...more };
    const dry = await call(s, { ...dto, invoiceUpdate: { invoiceId, choices, dryRun: true } }).then(
      () => ({ dryRun: false, wouldRefuse: "no dry run", invoicePreview: null }) as any,
      (e: any) => {
        if (!e?.result) throw e;
        return e.result;
      },
    );
    const p = dry.invoicePreview;
    const save = () =>
      call(s, {
        ...dto,
        invoiceUpdate: {
          invoiceId,
          choices,
          expectedUpdatedAt: p.updatedAt,
          expectedNewTotal: p.newInvoiceTotal,
          expectedOrderTotal: p.orderTotalAfter,
        },
      }).then(
        () => ({ code: "saved", message: null }),
        (e: any) => ({
          code: e?.response?.code ?? e.message,
          message: e?.response?.message ?? null,
        }),
      );
    return { dry, p, save };
  }
  const shown = (s: Sale, p: any) => ({
    draft: p.newInvoiceTotal,
    order: p.orderTotalAfter,
    others: p.otherInvoices?.map((o: any) => [
      s.invoices.findIndex((i) => i.id === o.invoiceId),
      o.invoiceNumber === s.invoices.find((i) => i.id === o.invoiceId)?.invoiceNumber,
      o.totalNow,
      o.newTotal,
    ]),
  });
  const keep = (s: Sale, k: number) => ({ [`order:${s.lines[k].id}`]: "KEEP_INVOICE" });
  const use = (s: Sale, k: number) => ({ [`order:${s.lines[k].id}`]: "USE_ORDER" });

  /** INV-1 sent with A 10 x 10.00; INV-2 the draft with 8 of B's 10. */
  const split = (more: Partial<Shape> = {}, first: Partial<Inv> = {}, second: Partial<Inv> = {}) =>
    sale({
      lines: [10, 10],
      invoices: [
        { status: "SENT", items: [{ line: A, qty: 10 }], ...first },
        { items: [{ line: B, qty: 8 }], ...second },
      ],
      ...more,
    });

  describe.each(["unset", "on"])("setting %s", (mode) => {
    beforeEach(() => {
      setting = mode;
    });

    it.each([
      ["linked", true],
      ["unlinked", false],
    ])(
      "Keep invoice, the draft's line %s: INV-1 30.00, the draft 80.00, the order's A at 3.00",
      async (_name, linked) => {
        const s = await split({}, {}, { items: [{ line: B, qty: 8, linked }] });
        const { dry, p, save } = await sheet(s, 1, [priceOf(s, A, 3)], keep(s, B));
        const before = await totals(s);
        const answer = await save();
        const now = await totals(s);
        expect({ wouldRefuse: dry.wouldRefuse, shown: shown(s, p), before, answer, now }).toEqual({
          wouldRefuse: null,
          shown: { draft: 80, order: 130, others: [[0, true, 100, 30]] },
          before: { invoices: [100, 80], order: 200, lines: expect.anything() },
          answer: { code: "saved", message: null },
          now: {
            invoices: [30, 80],
            order: 130,
            lines: [
              [10, 3, 10],
              [10, 10, 8],
            ],
          },
        });
      },
      120_000,
    );

    it("Use order: INV-1 30.00, the draft 100.00, the order 130.00", async () => {
      const s = await split();
      const { dry, p, save } = await sheet(s, 1, [priceOf(s, A, 3)], use(s, B));
      const answer = await save();
      const now = await totals(s);
      expect({ wouldRefuse: dry.wouldRefuse, shown: shown(s, p), answer, now }).toEqual({
        wouldRefuse: null,
        shown: { draft: 100, order: 130, others: [[0, true, 100, 30]] },
        answer: { code: "saved", message: null },
        now: {
          invoices: [30, 100],
          order: 130,
          lines: [
            [10, 3, 10],
            [10, 10, 10],
          ],
        },
      });
    }, 120_000);
  });
});
