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
import { ConflictException, Logger } from "@nestjs/common";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { InvoicesService } from "../invoices/invoices.service";
import { UpdateFromOrderService } from "../invoices/update-from-order";
import { attachInvoicesNeedReview } from "./order-invoices-review";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { appendInvoiceSyncRevisionInTx, latestEditRevisionNumber } from "./order-revisions";
import { OrdersService } from "./orders.service";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

type Bill =
  | { line: number; qty: number; linked?: boolean; price?: number; subtotal?: number }
  | { fee: string; amount: number; taxed?: boolean }
  /** One of a product the order doesn't have, with no link: nothing can prove which order line it bills. */
  | { stray: number };
type Inv = {
  status?: "DRAFT" | "SENT" | "PARTIAL" | "PAID";
  items: Bill[];
  shippingFee?: number;
  discount?: number;
  /** The tax as stored, when it isn't the invoice's own lines less its discount. */
  taxAmount?: number;
  paid?: number;
  /** A live credit memo: on this order line's invoice row, or made on the invoice with no line. */
  memo?: { amount: number; qty?: number; line?: number };
};
type Shape = {
  status?: string;
  /** Quantities of the order's lines, 10.00 (`price`) each; with `pack`, pieces of a 10.00 box. */
  lines: number[];
  price?: number;
  pack?: number;
  delivered?: boolean;
  invoices: Inv[];
  /** Percent. */
  tax?: number;
  /** A category tax of 10% of the sale on the first product. */
  category?: boolean;
  shippingFee?: number;
  discount?: number;
};

const A = 0;
const B = 1;
const C = 2;
const cents = (n: unknown) => Math.round(Number(n) * 100) / 100;

describeDb("W-2783: Update from order keeps every invoice of the sale right", () => {
  let pool: Pool;
  let raw: PrismaClient;
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let orders: any;
  let setting = "unset"; // the invoice-first setting the order door reads
  let taxSetting: string | null = null;
  let filed: string | null = null; // the invoice whose month's ledger is locked
  const run = randomUUID().slice(0, 8);
  const slug = assertTestTenant(`qa-w2783-${run}`, "update-from-order-siblings.db.spec.ts");
  let tenantId = "";
  let categoryId = "";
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
      ledger: {
        settleRegulatedLedger: async (_db: unknown, bill: { invoiceId: string }) => {
          if (bill.invoiceId === filed)
            throw new ConflictException({ code: API_ERROR_CODES.LEDGER_PERIOD_LOCKED });
        },
      },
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
    categoryId = (
      await raw.trackedCategory.create({
        data: {
          tenantId,
          name: `w2783 ${run}`,
          taxType: "PERCENT_OF_SALE",
          rate: 0.1,
        },
      })
    ).id;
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

  beforeEach(async () => {
    await raw.customer.update({ where: { id: customerId }, data: { isTaxExempt: false } });
    setting = "unset";
    taxSetting = null;
    filed = null;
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
    await raw.productUnit.deleteMany(w);
    await raw.product.deleteMany(w);
    await raw.trackedCategory.deleteMany(w);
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
    const levied = (k: number, subtotal: number) =>
      s.category && k === A
        ? {
            trackedCategoryId: categoryId,
            categoryTaxType: "PERCENT_OF_SALE" as const,
            categoryTaxRate: 0.1,
            categoryTaxAmount: cents(subtotal * 0.1),
          }
        : {};
    const levyOf = (k: number, subtotal: number) => levied(k, subtotal).categoryTaxAmount ?? 0;
    const products: any[] = [];
    for (const [k] of s.lines.entries())
      products.push(
        await raw.product.create({
          data: {
            name: `w2783 item ${"ABCD"[k]} ${run} ${(seq += 1)}`,
            unit: "ea",
            pricePerUnit: "10.00",
            currentStock: "500",
            trackedCategoryId: levied(k, 0).trackedCategoryId,
            tenantId,
          },
        }),
      );
    const each = s.price ?? 10;
    const priced = (qty: number, price = each) => cents((qty * price) / (s.pack ?? 1));
    const billed = (it: Bill) =>
      "stray" in it
        ? it.stray
        : "fee" in it
          ? it.amount
          : (it.subtotal ?? priced(it.qty, it.price));
    const boxed = (qty: number) =>
      s.pack ? { boxes: Math.floor(qty / s.pack), pieces: qty % s.pack, unitsPerBox: s.pack } : {};
    const subtotal = s.lines.reduce((n, q) => n + priced(q), 0);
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
        total: cents(
          base +
            tax +
            (s.shippingFee ?? 0) +
            s.lines.reduce((n, q, k) => n + levyOf(k, priced(q)), 0),
        ),
      } as any,
    });
    const lines: any[] = [];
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
            unitPrice: each,
            subtotal: priced(qty),
            ...boxed(qty),
            ...levied(k, priced(qty)),
            ...(s.delivered ? { deliveredQty: qty, status: "DELIVERED" as const } : {}),
          },
        }),
      );
    const stray = await raw.product.create({
      data: {
        name: `w2783 stray ${run} ${(seq += 1)}`,
        unit: "ea",
        pricePerUnit: "5.00",
        tenantId,
      },
    });
    const invoices: any[] = [];
    for (const [n, i] of s.invoices.entries()) {
      const items = i.items.map((it, position) =>
        "stray" in it
          ? {
              tenantId,
              position,
              productId: stray.id,
              description: stray.name,
              qty: 1,
              unitPrice: it.stray,
              subtotal: it.stray,
              taxRate: rate,
            }
          : "fee" in it
            ? {
                tenantId,
                position,
                description: it.fee,
                qty: 1,
                unitPrice: it.amount,
                subtotal: it.amount,
                taxRate: it.taxed ? rate : 0,
              }
            : {
                tenantId,
                position,
                orderItemId: it.linked === false ? null : lines[it.line].id,
                productId: products[it.line].id,
                description: products[it.line].name,
                qty: it.qty,
                unitPrice: it.price ?? each,
                subtotal: billed(it),
                ...boxed(it.qty),
                ...levied(it.line, billed(it)),
                taxRate: rate,
              },
      );
      const goods = i.items.reduce((t, it) => t + ("fee" in it && !it.taxed ? 0 : billed(it)), 0);
      const sum = items.reduce((t, it) => t + it.subtotal, 0);
      const levy = i.items.reduce(
        (t, it) => t + ("line" in it ? levyOf(it.line, billed(it)) : 0),
        0,
      );
      const taxAmount = i.taxAmount ?? cents((goods - (i.discount ?? 0)) * rate + levy);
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
                        qty,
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
    // as the order page: each request names the revision of the order the editor opened
    const expectedRevisionNumber = await latestEditRevisionNumber(raw, s.order.id);
    const dto = { replaceAll: false, items, expectedRevisionNumber, ...more };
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
        (r: any): any => ({
          code: "saved",
          message: null,
          ...(r?.orderTotalChangedTo != null ? { order: r.orderTotalChangedTo } : {}),
          ...(r?.invoicesLeftAsIs
            ? {
                left: r.invoicesLeftAsIs.map((l: any) => [
                  l.invoiceNumber,
                  l.total,
                  ...(l.changed ? ["changed"] : []),
                ]),
              }
            : {}),
          ...(r?.invoicesRestated
            ? {
                moved: r.invoicesRestated.map((m: any) => [
                  m.invoiceNumber,
                  m.totalBefore,
                  m.totalAfter,
                ]),
              }
            : {}),
        }),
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
      ...(o.staysAsIs ? ["stays"] : []),
    ]),
  });
  /**
   * "Invoices need review" as the office's order page reads it: today from counts and links only, so an invoice left at
   * another price or fee answers false here, and only the save's own answer names it.
   */
  const flagged = (s: Sale) =>
    tenantCtx.run(tenantId, async () => {
      const order: any = { id: s.order.id, tenantId };
      await attachInvoicesNeedReview(prisma.forTenant() as any, order, admin);
      return order.invoicesNeedReview.flagged as boolean;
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
          answer: {
            code: "saved",
            message: null,
            moved: [[s.invoices[0].invoiceNumber, 100, 30]],
          },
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
        answer: {
          code: "saved",
          message: null,
          moved: [[s.invoices[0].invoiceNumber, 100, 30]],
        },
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

    /** The dry run and the save, side by side: the sheet's figures and what the rows hold after. */
    const both = async (
      s: Sale,
      items: object[],
      choices: Record<string, string>,
      more: object = {},
      on = s.invoices.length - 1,
    ) => {
      const { dry, p, save } = await sheet(s, on, items, choices, more);
      const answer = await save();
      const now = await totals(s);
      return {
        wouldRefuse: dry.wouldRefuse,
        shown: shown(s, p),
        answer: answer.code,
        left: answer.left,
        now,
      };
    };
    /** Preview = save, to the cent, for the draft, the order and every other invoice. */
    const agree = (r: Awaited<ReturnType<typeof both>>, before: number[]) => {
      expect({ wouldRefuse: r.wouldRefuse, answer: r.answer }).toEqual({
        wouldRefuse: null,
        answer: "saved",
      });
      expect(r.shown.draft).toBe(r.now.invoices.at(-1));
      expect(r.shown.order).toBe(r.now.order);
      expect(r.shown.others ?? []).toEqual(
        r.now.invoices
          .slice(0, -1)
          .flatMap((t, i) => (t === before[i] ? [] : [[i, true, before[i], t]])),
      );
    };

    it.each([
      ["a draft", { status: "DRAFT" }, "DRAFT"],
      ["paid in part, 20.00", { status: "PARTIAL", paid: 20 }, "PARTIAL"],
      ["paid the new total, 30.00", { status: "PARTIAL", paid: 30 }, "PAID"],
    ] as Array<[string, Partial<Inv>, string]>)(
      "the other invoice is %s: 30.00",
      async (_name, first, status) => {
        const s = await split({}, first);
        const r = await both(s, [priceOf(s, A, 3)], keep(s, B));
        agree(r, [100, 80]);
        expect(r.now.invoices).toEqual([30, 80]);
        expect((await state(s)).invoices[0].status).toBe(status);
      },
      120_000,
    );

    describe.each([
      ["paid 50.00", { status: "PARTIAL", paid: 50 }],
      ["paid in full", { status: "PAID", paid: 100 }],
      ["with a memo on the invoice", { memo: { amount: 5 } }],
      ["with a memo on the line", { memo: { amount: 10, line: A } }],
    ] as Array<[string, Partial<Inv>]>)("the other invoice is %s", (_name, first) => {
      it.each([
        ["Keep, 2 of B unbilled, so the order keeps the typed 3.00", keep, 80, 3, 130],
        ["Use order, all billed, so the order follows its invoices", use, 100, 10, 200],
      ])(
        "%s: it stays as it is, the draft is saved, the answer names it",
        async (_n, pick, draft, price, order) => {
          const s = await split({}, first);
          const still = (await state(s)).invoices[0];
          expect(await flagged(s)).toBe(false);
          const { dry, p, save } = await sheet(s, 1, [priceOf(s, A, 3)], pick(s, B));
          const answer = await save();
          expect({
            wouldRefuse: dry.wouldRefuse,
            shown: shown(s, p),
            answer,
            now: await totals(s),
            flagged: await flagged(s),
          }).toEqual({
            wouldRefuse: null,
            shown: { draft, order, others: [[0, true, 100, 100, "stays"]] },
            answer: { code: "saved", message: null, left: [[still.invoiceNumber, 100]] },
            now: {
              invoices: [100, draft],
              order,
              lines: [
                [10, price, 10],
                [10, 10, draft / 10],
              ],
            },
            flagged: false, // at most the price differs
          });
          expect((await state(s)).invoices[0]).toEqual(still);
          // The step after it still works: a plain edit of the draft's own line. With the setting on and 2 of B unbilled,
          // that edit restates every invoice of the sale by its own rules, as before.
          if (mode === "on" && pick === keep) return;
          await call(s, { replaceAll: false, items: [priceOf(s, B, 8)] });
          expect((await totals(s)).invoices[0]).toBe(100);
        },
        120_000,
      );
    });

    it("R-4535: A's billed count reads 8 while INV-1 bills 10: the sheet says out of step, so it can save", async () => {
      const s = await split({}, {}, { items: [{ line: B, qty: 10 }] });
      await raw.orderItem.update({ where: { id: s.lines[A].id }, data: { invoicedQty: 8 } });
      const items = [priceOf(s, A, 3)];
      const refused = await call(s, { replaceAll: false, items }).catch((e: any) => e.response);
      expect(refused.code).toBe(API_ERROR_CODES.ORDER_INVOICES_NEED_REVIEW);
      const { dry, p, save } = await sheet(s, 1, items, {});
      expect({
        outOfStep: [refused.invoicePreview.outOfStep, p.outOfStep],
        wouldRefuse: dry.wouldRefuse,
        shown: shown(s, p),
        answer: await save(),
        now: await totals(s),
      }).toEqual({
        outOfStep: [true, true],
        wouldRefuse: null,
        shown: { draft: 100, order: 130, others: [[0, true, 100, 30]] },
        answer: {
          code: "saved",
          message: null,
          moved: [[s.invoices[0].invoiceNumber, 100, 30]],
        },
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

    const pay = (s: Sale) =>
      raw.invoicePayment.create({
        data: {
          tenantId,
          invoiceId: s.invoices[0].id,
          amount: 50,
          method: "CASH",
          status: "PAID",
        } as any,
      });

    it.each([
      { pick: "Keep", choice: keep, stays: [100, 80, 130], follows: [30, 80, 130] },
      { pick: "Use order", choice: use, stays: [100, 100, 200], follows: [30, 100, 130] },
    ])(
      "a payment on the other invoice, or its void, while the sheet is open never stops the save; $pick",
      async ({ choice, stays, follows }) => {
        const after = async (s: Sale) => {
          const t = await totals(s);
          return [...t.invoices, t.order];
        };
        const s = await split();
        const open = await sheet(s, 1, [priceOf(s, A, 3)], choice(s, B));
        expect(shown(s, open.p).others).toEqual([[0, true, 100, 30]]);
        await pay(s);
        expect(await open.save()).toMatchObject({
          code: "saved",
          left: [[s.invoices[0].invoiceNumber, 100]],
        });
        expect(await after(s)).toEqual(stays);

        const v = await split();
        const paid = await pay(v);
        const again = await sheet(v, 1, [priceOf(v, A, 3)], choice(v, B));
        expect(shown(v, again.p).others).toEqual([[0, true, 100, 100, "stays"]]);
        await raw.invoicePayment.update({ where: { id: paid.id }, data: { status: "VOID" } });
        const saved = await again.save();
        expect(saved).toMatchObject({
          code: "saved",
          moved: [[v.invoices[0].invoiceNumber, 100, 30]],
        });
        expect(saved.left).toBeUndefined();
        expect(await after(v)).toEqual(follows);
      },
      120_000,
    );

    it("the order edited while the sheet is open still stops, with a payment on the other invoice too", async () => {
      const s = await split();
      const open = await sheet(s, 1, [priceOf(s, A, 3)], use(s, B));
      await pay(s);
      await appendInvoiceSyncRevisionInTx(raw as any, tenantId, s.order.id);
      const before = await state(s);
      expect((await open.save()).code).toBe(API_ERROR_CODES.ORDER_REVISION_STALE);
      expect(await state(s)).toEqual(before);
    }, 120_000);

    it("another draft gets a 10.00 discount while the sheet is open: saved with it, both new totals named", async () => {
      const two = () => split({}, { status: "DRAFT" }, { items: [{ line: B, qty: 10 }] });
      const discount = async (s: Sale) => {
        await raw.invoice.update({
          where: { id: s.invoices[0].id },
          data: { discount: 10, total: 90 },
        });
        await raw.order.update({ where: { id: s.order.id }, data: { total: 190 } });
      };
      const s = await two();
      const open = await sheet(s, 1, [priceOf(s, A, 12)], {});
      expect(shown(s, open.p)).toMatchObject({ order: 220, others: [[0, true, 100, 120]] });
      await discount(s);
      expect(await open.save()).toEqual({
        code: "saved",
        message: null,
        order: 210,
        left: [[s.invoices[0].invoiceNumber, 110, "changed"]],
      });
      expect(await totals(s)).toMatchObject({ invoices: [110, 100], order: 210 });

      // only the sheet's own invoice edited: the other one isn't written, the order total still differs
      const t = await two();
      const again = await sheet(t, 1, [priceOf(t, B, 12)], use(t, B));
      expect(shown(t, again.p)).toMatchObject({ order: 220, others: undefined });
      await discount(t);
      expect(await again.save()).toEqual({ code: "saved", message: null, order: 210 });
      expect(await totals(t)).toMatchObject({ invoices: [90, 120], order: 210 });
    }, 120_000);

    describe("a line on both invoices, 6 sent and 4 on the draft", () => {
      const shared = () =>
        sale({
          status: "CONFIRMED",
          lines: [10, 10],
          invoices: [
            { status: "SENT", items: [{ line: A, qty: 6 }] },
            {
              items: [
                { line: A, qty: 4 },
                { line: B, qty: 10 },
              ],
            },
          ],
        });
      const ack = { ackSentRevert: true };

      it("the sent one voided meanwhile: the draft bills its 6 too, and the answer names the new total", async () => {
        const s = await shared();
        const open = await sheet(s, 1, [priceOf(s, B, 9)], { ...use(s, A), ...use(s, B) }, ack);
        expect(open.p.newInvoiceTotal).toBe(130);
        await raw.invoice.update({ where: { id: s.invoices[0].id }, data: { status: "VOID" } });
        await raw.orderItem.update({ where: { id: s.lines[A].id }, data: { invoicedQty: 4 } });
        expect(await open.save()).toMatchObject({
          code: "saved",
          left: [[s.invoices[1].invoiceNumber, 190, "changed"]],
        });
        expect(await totals(s)).toMatchObject({ invoices: [60, 190], order: 190 });
      }, 120_000);
    });

    /** The way in: a plain save is refused with the sheet of invoice `on`. */
    const refused = async (s: Sale, items: object[]) => {
      const e = await call(s, { replaceAll: false, items }).then(
        () => ({ code: "saved" }) as any,
        (x: any) => x.response,
      );
      expect(e.code).toBe(API_ERROR_CODES.ORDER_INVOICES_NEED_REVIEW);
      return { others: shown(s, e.invoicePreview).others };
    };

    describe.each([
      ["on its way", { status: "OUT_FOR_DELIVERY" }],
      ["delivered", { status: "DELIVERED", delivered: true }],
    ])("R-4534: a line this edit doesn't touch keeps its own price, the order %s", (_o, order) => {
      // the draft bills B with no link, so a plain price edit is refused and opens the sheet
      const unlinked = { items: [{ line: B, qty: 8, linked: false }] };
      const adjusted = (price: number, more: Partial<Inv> = {}) => ({
        items: [{ line: A, qty: 10, price }],
        ...more,
      });
      const adjustments: Array<[string, Partial<Inv>]> = [
        ["sent, adjusted to 9.00", adjusted(9)],
        ["paid, adjusted to 9.00", adjusted(9, { status: "PAID", paid: 90 })],
        ["sent, adjusted to 11.00", adjusted(11)],
      ];
      it.each(
        adjustments.flatMap(([name, first]) => [
          { name, first, typed: 12, edit: "B's price typed, Keep", pick: keep, draft: 80 },
          { name, first, typed: 12, edit: "B's price typed, Use order", pick: use, draft: 120 },
          { name, first, typed: 10, edit: "only a note", pick: keep, draft: 80 },
        ]),
      )(
        "$name; $edit: nothing is written on it",
        async ({ first, typed, pick, draft }) => {
          const s = await split(order, first, unlinked);
          const still = (await state(s)).invoices[0];
          const items = [priceOf(s, B, typed)];
          if (typed !== 10) expect(await refused(s, items)).toEqual({ others: undefined });
          const note = typed === 10 ? { orderNotes: "Call first" } : {};
          const r = await both(s, items, pick(s, B), note);
          agree(r, [Number(still.total), 80]);
          expect(r.now.invoices).toEqual([Number(still.total), draft]);
          expect((await state(s)).invoices[0]).toEqual(still);
        },
        120_000,
      );

      it("the adjusted line beside a typed one on the same invoice: only the typed one moves", async () => {
        const s = await split(
          { ...order, lines: [10, 10, 10] },
          {
            items: [
              { line: A, qty: 4, price: 9 },
              { line: A, qty: 6, price: 8 },
              { line: C, qty: 10 },
            ],
          },
          unlinked,
        );
        const rows = async () =>
          (await state(s)).invoices[0].items.filter((i) => i.orderItemId === s.lines[A].id);
        const still = await rows();
        await refused(s, [priceOf(s, C, 12)]);
        const r = await both(s, [priceOf(s, C, 12)], keep(s, B));
        agree(r, [184, 80]);
        expect(r.now.invoices).toEqual([204, 80]); // 36 + 48, and C's 10 at 12.00
        expect(await rows()).toEqual(still);
      }, 120_000);
    });

    describe("R-4534: a box of 12 at 10.50 split 3 and 9: 2.63 and 7.87 stay", () => {
      const split39 = (status: string) =>
        sale({
          status,
          price: 10.5,
          pack: 12,
          lines: [12, 12],
          invoices: [
            {
              items: [
                { line: A, qty: 3, subtotal: 2.63 },
                { line: B, qty: 12, linked: false },
              ],
            },
            { status: "SENT", items: [{ line: A, qty: 9, subtotal: 7.87 }] },
          ],
        });
      const typedB = (s: Sale) => ({ id: s.lines[B].id, boxes: 1, pieces: 0, unitPrice: 12 });

      it("saved before the order is on its way: the order line keeps 10.50", async () => {
        const s = await split39("CONFIRMED");
        const { dry, p, save } = await sheet(
          s,
          0,
          [typedB(s)],
          { ...keep(s, A), ...keep(s, B) },
          { ackSentRevert: true },
        );
        expect({ wouldRefuse: dry.wouldRefuse, shown: shown(s, p), answer: await save() }).toEqual({
          wouldRefuse: null,
          shown: { draft: 13.13, order: 21, others: undefined },
          answer: { code: "saved", message: null },
        });
        const now = await state(s);
        expect(now.invoices.map((i) => i.items.map((l) => Number(l.subtotal)))).toEqual([
          [2.63, 10.5],
          [7.87],
        ]);
        expect(now.order.lineItems.map((l) => Number(l.subtotal))).toEqual([10.5, 10.5]);
      }, 120_000);

      it("the sheet a refused save opens on an order on its way leaves the other invoice out", async () => {
        const s = await split39("OUT_FOR_DELIVERY");
        expect(await refused(s, [typedB(s)])).toEqual({ others: undefined });
      }, 120_000);
    });

    it.each([
      ["a product", false],
      ["a custom line", true],
    ])(
      "R-4534: a save that sends the whole list writes the lines new; %s left as it was still keeps its price",
      async (_n, custom) => {
        const s = await split(
          { status: "CONFIRMED" },
          { items: [{ line: A, qty: 10, price: 9 }] },
          { items: [{ line: B, qty: 10 }] },
        );
        const name = "Acme shelf help";
        if (custom) {
          await raw.orderItem.update({
            where: { id: s.lines[A].id },
            data: { productId: null, name },
          });
          await raw.invoiceItem.updateMany({
            where: { orderItemId: s.lines[A].id },
            data: { productId: null, description: name },
          });
        }
        const r = await both(
          s,
          [
            {
              ...(custom ? { name } : { productId: s.lines[A].productId }),
              qty: 10,
              unitPrice: 10,
            },
            { productId: s.lines[B].productId, qty: 10, unitPrice: 10 },
            { name: "Delivery help", qty: 1, unitPrice: 5 },
          ],
          {},
          { replaceAll: true, ackSentRevert: true },
        );
        agree(r, [90, 100]);
        expect(r.now.invoices).toEqual([90, 105]);
        const row = (await state(s)).invoices[0].items[0];
        expect([Number(row.unitPrice), Number(row.subtotal)]).toEqual([9, 90]);
        expect(await raw.orderItem.count({ where: { id: s.lines[A].id } })).toBe(0); // the lines did get new ids
      },
      120_000,
    );

    it("the other invoice bills a product nothing can place: it stays as it is, the draft is saved", async () => {
      const s = await split({}, { items: [{ line: A, qty: 10 }, { stray: 5 }] });
      const r = await both(s, [priceOf(s, A, 3)], use(s, B));
      expect(r).toMatchObject({
        wouldRefuse: null,
        answer: "saved",
        shown: { draft: 100, order: 205, others: [[0, true, 105, 105, "stays"]] },
        now: { invoices: [105, 100], order: 205 },
      });
      expect(r.now.lines[A]).toEqual([10, 10, 10]);
      expect(r.left).toEqual([[s.invoices[0].invoiceNumber, 105]]);
      expect(await flagged(s)).toBe(false); // the order has a line for the 5.00 now
    }, 120_000);

    it("the other invoice's month is filed: it stays as it is, nothing of it half written", async () => {
      const s = await split();
      const still = (await state(s)).invoices[0];
      filed = still.id;
      const r = await both(s, [priceOf(s, A, 3)], use(s, B));
      expect(r).toMatchObject({
        wouldRefuse: null,
        answer: "saved",
        shown: { draft: 100, order: 200, others: [[0, true, 100, 100, "stays"]] },
        now: { invoices: [100, 100], order: 200 },
      });
      expect((await state(s)).invoices[0]).toEqual(still);
      expect(r.left).toEqual([[still.invoiceNumber, 100]]);
      expect(await flagged(s)).toBe(false);
    }, 120_000);

    it("one invoice can't follow, another can: each gets its own answer", async () => {
      const s = await sale({
        lines: [10, 10, 10],
        invoices: [
          { status: "PAID", paid: 100, items: [{ line: A, qty: 10 }] },
          { status: "SENT", items: [{ line: C, qty: 10 }] },
          { items: [{ line: B, qty: 8 }] },
        ],
      });
      const r = await both(s, [priceOf(s, A, 3), priceOf(s, C, 5)], use(s, B));
      expect(r).toMatchObject({
        wouldRefuse: null,
        answer: "saved",
        shown: {
          draft: 100,
          order: 250,
          others: [
            [0, true, 100, 100, "stays"],
            [1, true, 100, 50],
          ],
        },
        now: { invoices: [100, 50, 100], order: 250 },
      });
    }, 120_000);

    it.each([
      ["a count typed lower", (s: Sale) => ({ ...priceOf(s, A, 10), qty: 7 }), 170, [7, 10, 7]],
      [
        "the product taken off",
        (s: Sale) => ({ id: s.lines[A].id, action: "CANCEL" }),
        100,
        [0, 10, 10],
      ],
    ] as Array<[string, (s: Sale) => object, number, any]>)(
      "%s on an invoice paid in full: the invoice stays; Use order brings the order back to it, Keep asks for review",
      async (_name, typed, kept, line) => {
        const paid = () => split({}, { status: "PAID", paid: 100 });
        const s = await paid();
        const r = await both(s, [typed(s)], use(s, B));
        expect(r).toMatchObject({
          wouldRefuse: null,
          answer: "saved",
          shown: { draft: 100, order: 200, others: [[0, true, 100, 100, "stays"]] },
          now: { invoices: [100, 100], order: 200 },
          left: [[s.invoices[0].invoiceNumber, 100]],
        });
        expect(r.now.lines[A]).toEqual([10, 10, 10]);
        expect(await flagged(s)).toBe(false);

        const k = await paid();
        const q = await both(k, [typed(k)], keep(k, B));
        expect(q).toMatchObject({
          wouldRefuse: null,
          answer: "saved",
          shown: { draft: 80, order: kept, others: [[0, true, 100, 100, "stays"]] },
          now: { invoices: [100, 80], order: kept },
          left: [[k.invoices[0].invoiceNumber, 100]],
        });
        expect(q.now.lines[A]).toEqual(line); // taken off, INV-1 still bills its 10 (red: 0, and the next edit refused)
        expect(await flagged(k)).toBe(true);
      },
      120_000,
    );

    it("a lower fee typed, the invoice with the fee paid in full: it stays, and the order keeps that fee", async () => {
      const s = await split({ shippingFee: 12 }, { status: "PAID", paid: 112, shippingFee: 12 });
      const r = await both(s, [priceOf(s, B, 10)], use(s, B), { shippingFee: 5 });
      expect(r).toMatchObject({
        wouldRefuse: null,
        answer: "saved",
        shown: { draft: 100, order: 212, others: [[0, true, 112, 112, "stays"]] },
        now: { invoices: [112, 100], order: 212 },
        left: [[s.invoices[0].invoiceNumber, 112]],
      });
      expect(await flagged(s)).toBe(false); // the order and its invoices agree
    }, 120_000);

    it("an invoice paid in full whose price goes up owes the rest", async () => {
      const s = await split({}, { status: "PAID", paid: 100 });
      const r = await both(s, [priceOf(s, A, 12)], keep(s, B));
      agree(r, [100, 80]);
      expect(r.now).toMatchObject({ invoices: [120, 80], order: 220 });
      expect((await state(s)).invoices[0].status).toBe("PARTIAL");
    }, 120_000);

    it("two other invoices: both follow, one that nothing changes on is not rewritten", async () => {
      const s = await sale({
        lines: [10, 10, 10],
        invoices: [
          { status: "SENT", items: [{ line: A, qty: 10 }] },
          { status: "SENT", items: [{ line: C, qty: 10 }] },
          { items: [{ line: B, qty: 8 }] },
        ],
      });
      const still = (await state(s)).invoices[1];
      const one = await both(s, [priceOf(s, A, 3)], keep(s, B));
      agree(one, [100, 100, 80]);
      expect(one.now.invoices).toEqual([30, 100, 80]);
      expect((await state(s)).invoices[1]).toEqual(still);
      expect(await raw.auditLog.count({ where: { entityId: still.id } })).toBe(0);
      const two = await both(s, [priceOf(s, A, 4), priceOf(s, C, 5)], use(s, B));
      agree(two, [30, 100, 80]);
      expect(two.now).toMatchObject({ invoices: [40, 50, 100], order: 190 });
    }, 120_000);

    it("a line of 4 on the other invoice and 6 on the draft: 12.00 and 18.00, all 10 billed", async () => {
      const s = await sale({
        status: "CONFIRMED",
        lines: [10],
        invoices: [
          { status: "DRAFT", items: [{ line: A, qty: 4 }] },
          { items: [{ line: A, qty: 6 }] },
        ],
      });
      const r = await both(s, [priceOf(s, A, 3)], use(s, A));
      agree(r, [40, 60]);
      expect(r.now).toEqual({ invoices: [12, 18], order: 30, lines: [[10, 3, 10]] });
    }, 120_000);

    it("a count typed higher goes on the draft; the other invoice stays as it is", async () => {
      const s = await split({ status: "CONFIRMED" }, { status: "DRAFT" });
      const r = await both(s, [{ ...priceOf(s, A, 10), qty: 12 }], keep(s, B));
      agree(r, [100, 80]);
      expect(r.now).toMatchObject({ invoices: [100, 100], order: 220 });
      expect(await raw.auditLog.count({ where: { entityId: s.invoices[0].id } })).toBe(0);
    }, 120_000);

    it("a count typed lower comes off the sent invoice that bills it", async () => {
      const s = await split();
      const r = await both(s, [{ ...priceOf(s, A, 10), qty: 7 }], keep(s, B));
      agree(r, [100, 80]);
      expect(r.now).toMatchObject({ invoices: [70, 80], order: 170 });
    }, 120_000);

    it("a box of 3 shared by three invoices: the parts add up to the box, to the cent", async () => {
      const s = await sale({
        status: "CONFIRMED",
        lines: [3],
        pack: 3,
        invoices: [
          { status: "DRAFT", items: [{ line: A, qty: 1, subtotal: 3.33 }] },
          { status: "DRAFT", items: [{ line: A, qty: 1, subtotal: 3.34 }] },
          { items: [{ line: A, qty: 1, subtotal: 3.33 }] },
        ],
      });
      const r = await both(
        s,
        [{ id: s.lines[A].id, boxes: 1, pieces: 0, unitPrice: 20 }],
        use(s, A),
      );
      agree(r, [3.33, 3.34, 3.33]);
      expect(r.now.invoices.reduce((t, x) => cents(t + x), 0)).toBe(20);
      expect(r.now.order).toBe(20);
    }, 120_000);

    it.each([
      [
        "the draft",
        {},
        {
          items: [
            { line: B, qty: 8 },
            { fee: "Pallet hire", amount: 7 },
          ],
        },
        [30, 87],
      ],
      [
        "the sent invoice",
        {
          items: [
            { line: A, qty: 10 },
            { fee: "Pallet hire", amount: 7 },
          ],
        },
        {},
        [37, 80],
      ],
    ] as Array<[string, Partial<Inv>, Partial<Inv>, number[]]>)(
      "a hand charge on %s is kept once",
      async (_name, first, second, want) => {
        const s = await split({}, first, second);
        const before = (await totals(s)).invoices;
        const r = await both(s, [priceOf(s, A, 3)], keep(s, B));
        agree(r, before);
        expect(r.now.invoices).toEqual(want);
        const fees = (await state(s)).invoices.flatMap((i) => i.items.filter((x) => !x.productId));
        expect(fees.map((f) => Number(f.subtotal))).toEqual([7]);
      },
      120_000,
    );

    /** Each invoice's tax, and what they add up to. */
    const taxes = async (s: Sale) => {
      const { invoices, order } = await state(s);
      const each = invoices.map((i) => Number(i.taxAmount));
      return { each, sum: cents(each.reduce((t, x) => t + x, 0)), order: Number(order.tax) };
    };

    it.each([
      ["Keep", keep, [39.06, 81.19], { each: [2.06, 6.19], sum: 8.25, order: 9.9 }],
      ["Use order", use, [39.06, 102.84], { each: [2.06, 7.84], sum: 9.9, order: 9.9 }],
    ])(
      "%s, taxed, with an order fee and an order discount: tax and fee add up",
      async (_n, pick, invoices, want) => {
        const s = await split(
          { tax: 8.25, shippingFee: 12, discount: 10 },
          { shippingFee: 12, discount: 5 },
          { discount: 5 },
        );
        const before = (await totals(s)).invoices;
        const r = await both(s, [priceOf(s, A, 3)], pick(s, B));
        agree(r, before);
        expect(r.now).toMatchObject({ invoices, order: 141.9 });
        expect(await taxes(s)).toEqual(want);
        expect((await state(s)).invoices.map((i) => Number(i.shippingFee))).toEqual([12, 0]);
      },
      120_000,
    );

    it("a line of 4 and 6, taxed and discounted: both invoices make the order", async () => {
      const s = await sale({
        status: "CONFIRMED",
        lines: [10],
        tax: 10,
        discount: 10,
        invoices: [
          { status: "DRAFT", items: [{ line: A, qty: 4 }], discount: 4 },
          { items: [{ line: A, qty: 6 }], discount: 6 },
        ],
      });
      const r = await both(s, [priceOf(s, A, 3)], use(s, A));
      agree(r, [39.6, 59.4]);
      expect(r.now).toEqual({ invoices: [8.8, 13.2], order: 22, lines: [[10, 3, 10]] });
    }, 120_000);

    it("a category tax beside the sales tax follows the price once", async () => {
      const s = await split({ tax: 10, category: true });
      const r = await both(s, [priceOf(s, A, 3)], use(s, B));
      agree(r, [120, 88]);
      expect(r.now).toMatchObject({ invoices: [36, 110], order: 146 });
    }, 120_000);

    it("a taxed hand charge on the sent invoice keeps its amount and its tax", async () => {
      const fee = { fee: "Pallet hire", amount: 12, taxed: true };
      const s = await split({ tax: 10 }, { items: [{ line: A, qty: 10 }, fee] });
      const r = await both(s, [priceOf(s, A, 3)], keep(s, B));
      agree(r, [123.2, 88]);
      expect(r.now.invoices).toEqual([46.2, 88]);
    }, 120_000);

    it("a customer who is exempt now: the sheet names the invoice whose tax goes, an untouched one keeps its own", async () => {
      const s = await sale({
        lines: [10, 10, 10],
        tax: 10,
        invoices: [
          { status: "SENT", items: [{ line: A, qty: 10 }] },
          { status: "SENT", items: [{ line: C, qty: 10 }] },
          { items: [{ line: B, qty: 8 }] },
        ],
      });
      await raw.customer.update({ where: { id: customerId }, data: { isTaxExempt: true } });
      const still = (await state(s)).invoices[1];
      const r = await both(s, [priceOf(s, A, 3)], keep(s, B));
      agree(r, [110, 110, 88]);
      expect(r.now.invoices).toEqual([30, 110, 80]);
      expect((await state(s)).invoices[1]).toEqual(still);
    }, 120_000);

    describe("R-4534: a category tax on the sent invoice, A adjusted to 9.00, the customer exempt since", () => {
      const levied = (first: Partial<Inv> = {}, more: Partial<Shape> = {}) =>
        sale({
          lines: [10, 10, 10],
          tax: 8.25,
          category: true,
          invoices: [
            {
              status: "SENT",
              items: [
                { line: A, qty: 10, price: 9 },
                { line: C, qty: 10 },
              ],
              ...first,
            },
            { items: [{ line: B, qty: 10 }] },
          ],
          ...more,
        });
      const exempt = () =>
        raw.customer.update({ where: { id: customerId }, data: { isTaxExempt: true } });

      it.each([
        ["exempt since", true, 167.7],
        ["not exempt", false, 190.54],
      ])(
        "C typed 7.77, %s",
        async (_n, since, want) => {
          const s = await levied();
          const before = (await totals(s)).invoices;
          if (since) await exempt();
          const r = await both(s, [priceOf(s, C, 7.77)], use(s, B));
          agree(r, before);
          expect(r.now.invoices[0]).toBe(want);
          const { items, ...inv } = (await state(s)).invoices[0];
          const levy = items.reduce((t, i) => t + Number(i.categoryTaxAmount), 0);
          expect([levy, Number(inv.taxAmount) > 0]).toEqual([since ? 0 : 9, !since]);
          await call(s, { replaceAll: false, items: [], orderNotes: "Call first" });
          expect((await totals(s)).invoices[0]).toBe(want);
        },
        120_000,
      );

      it("A is a mixed pack billed in two rows, one of them credited: the rows stay, contents and memo with them", async () => {
        const s = await levied(
          {
            items: [
              { line: A, qty: 4, price: 9 },
              { line: A, qty: 6, price: 8 },
              { line: C, qty: 10 },
            ],
            memo: { amount: 5, qty: 1, line: A },
          },
          { lines: [10, 12, 10] }, // B part billed: a line in two rows is only edited then
        );
        const ofA = async () =>
          (
            await raw.invoiceItem.findMany({
              where: { invoiceId: s.invoices[0].id, orderItemId: s.lines[A].id },
              include: { components: true },
              orderBy: { position: "asc" },
            })
          ).map((i) => [
            i.id,
            i.components.length,
            Number(i.subtotal),
            Number(i.categoryTaxAmount),
          ]);
        const [four, six] = await ofA();
        const inside = [s.lines[B], s.lines[C]].map((l, position) => ({
          tenantId,
          invoiceItemId: four[0] as string,
          componentProductId: l.productId,
          qty: 2,
          name: "Acme mix",
          position,
        }));
        await raw.invoiceItemComponent.createMany({ data: inside });
        await exempt();
        const r = await both(s, [priceOf(s, C, 14)], keep(s, B));
        expect(r.answer).toBe("saved");
        expect(r.now.invoices[0]).toBe(224); // 36 + 48 + 140, no tax
        expect(await ofA()).toEqual([
          [four[0], 2, 36, 0],
          [six[0], 0, 48, 0],
        ]);
        const [memo] = await raw.creditNoteItem.findMany({
          where: { creditNote: { invoiceId: s.invoices[0].id } },
        });
        expect([four[0], six[0]]).toContain(memo.invoiceItemId);
      }, 120_000);

      it("only the fee typed, 5.00 to 2.00: the fee and the total move, every row as it was", async () => {
        const s = await levied({ shippingFee: 5 }, { shippingFee: 5 });
        await exempt();
        const still = (await state(s)).invoices[0];
        const r = await both(s, [], {}, { shippingFee: 2 });
        expect(r.answer).toBe("saved");
        const now = (await state(s)).invoices[0];
        expect([now.total, now.taxAmount, now.shippingFee].map(Number)).toEqual([216.68, 24.68, 2]);
        expect(r.shown.others).toEqual([[0, true, 219.68, 216.68]]);
        expect(now.items).toEqual(still.items);
      }, 120_000);
    });

    describe("R-4534: the unit of a line on the sent invoice, one box of 12 adjusted to 9.00", () => {
      const boxed = async (more: object) => {
        const s = await sale({
          status: "CONFIRMED",
          pack: 12,
          lines: [12, 12],
          invoices: [
            { status: "SENT", items: [{ line: A, qty: 12, price: 9 }] },
            { items: [{ line: B, qty: 12 }] },
          ],
        });
        const { id, productId } = s.lines[A];
        await raw.product.update({ where: { id: productId }, data: { unitsPerBox: 12 } });
        await raw.orderItem.update({ where: { id }, data: more });
        await raw.invoiceItem.updateMany({ where: { orderItemId: id }, data: more });
        return s;
      };
      const ack = { ackSentRevert: true };

      it("a unit renamed from Case to Carton: refused as before, nothing written", async () => {
        const s = await boxed({ unitLabel: "Case" });
        const { id, productId } = s.lines[A];
        await raw.productUnit.create({
          data: { tenantId, productId, label: "Carton", factorToBase: 12, price: "10.00" },
        });
        const before = await state(s);
        const items = [{ id, qty: 1, unitPrice: 10, unitLabel: "Carton" }];
        await expect(sheet(s, 1, items, use(s, B), ack)).rejects.toMatchObject({
          response: { code: API_ERROR_CODES.UNIT_AWARE_LINE },
        });
        expect(await state(s)).toEqual(before);
      }, 120_000);

      it("the save writes a pack where an old line had none: not an edit of the line, 9.00 stays", async () => {
        const s = await boxed({ unitsPerBox: null });
        const line = { id: s.lines[A].id, boxes: 1, pieces: 0, unitPrice: 10 };
        const r = await both(s, [line], use(s, B), ack);
        agree(r, [9, 10]);
        expect(r.now.invoices).toEqual([9, 10]);
        const now = await state(s);
        const row = now.invoices[0].items[0];
        expect([row.unitsPerBox, Number(row.subtotal)]).toEqual([null, 9]);
        expect(now.order.lineItems[A].unitsPerBox).toBe(12);
      }, 120_000);
    });

    it("an invoice nothing changes on keeps its stored tax to the cent, also when only its fee moves", async () => {
      const s = await split({ tax: 10, shippingFee: 12 }, { shippingFee: 12, taxAmount: 9.97 });
      const still = (await state(s)).invoices[0];
      const one = await both(s, [priceOf(s, B, 4)], use(s, B));
      agree(one, [121.97, 88]);
      expect(one.now.invoices).toEqual([121.97, 44]);
      expect((await state(s)).invoices[0]).toEqual(still);
      const two = await both(s, [], {}, { shippingFee: 5 });
      agree(two, [121.97, 44]);
      expect(two.now.invoices).toEqual([114.97, 44]);
    }, 120_000);

    it("cents left over: half a cent an invoice at most, 2 cents over four", async () => {
      const s = await sale({
        lines: [1, 1, 1, 1],
        tax: 5,
        invoices: [
          ...[0, 1, 2].map((line) => ({ status: "SENT" as const, items: [{ line, qty: 1 }] })),
          { items: [{ line: 3, qty: 1 }] },
        ],
      });
      const r = await both(
        s,
        [0, 1, 2, 3].map((k) => priceOf(s, k, 10.1)),
        use(s, 3),
      );
      agree(r, [10.5, 10.5, 10.5, 10.5]);
      expect(await taxes(s)).toEqual({ each: [0.51, 0.51, 0.51, 0.51], sum: 2.04, order: 2.02 });
    }, 120_000);

    it("a line two invoices would bill is refused once the order is on its way, as today", async () => {
      const s = await split();
      const before = await state(s);
      const r = await both(s, [{ ...priceOf(s, A, 10), qty: 12 }], keep(s, B));
      expect([r.wouldRefuse, r.answer]).toEqual(Array(2).fill("ORDER_INVOICES_NEED_REVIEW"));
      expect(await state(s)).toEqual(before);
    }, 120_000);

    it("a delivered count corrected in the same save: the kept draft stays as kept", async () => {
      const s = await split(
        { status: "PARTIALLY_DELIVERED", delivered: true },
        {},
        { items: [{ line: B, qty: 10, price: 9 }] },
      );
      const r = await both(s, [{ id: s.lines[A].id, qty: 7, correctDelivered: true }], keep(s, B));
      agree(r, [100, 90]);
      expect(r.now).toMatchObject({ invoices: [70, 90], order: 160 });
    }, 120_000);

    it("a product taken off the order leaves the sent invoice too", async () => {
      const s = await sale({
        lines: [10, 10, 10],
        invoices: [
          {
            status: "SENT",
            items: [
              { line: A, qty: 10 },
              { line: C, qty: 10 },
            ],
          },
          { items: [{ line: B, qty: 8 }] },
        ],
      });
      const r = await both(s, [{ id: s.lines[A].id, action: "CANCEL" }], keep(s, B));
      agree(r, [200, 80]);
      expect(r.now).toMatchObject({ invoices: [100, 80], order: 200 });
    }, 120_000);

    it("the sent invoice's only product taken off: it goes to 0.00, as a plain save does with the setting on", async () => {
      const s = await split();
      const r = await both(s, [{ id: s.lines[A].id, action: "CANCEL" }], keep(s, B));
      agree(r, [100, 80]);
      expect(r.now).toMatchObject({ invoices: [0, 80], order: 100 });
    }, 120_000);

    it("the other draft's only product taken off: it goes to 0.00", async () => {
      const s = await split({}, { status: "DRAFT" });
      const r = await both(s, [{ id: s.lines[A].id, action: "CANCEL" }], keep(s, B));
      agree(r, [100, 80]);
      expect(r.now).toMatchObject({ invoices: [0, 80], order: 100 });
    }, 120_000);
  });
});
