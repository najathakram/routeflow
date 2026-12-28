/**
 * W-2565, REAL Postgres: goods that came back on a credit memo and went on the shelf leave cost of goods, on the profit
 * report and on the gross margin card. Returns are made through the two services the screens use (a return received and
 * refunded as credit, and a credit memo made with products), always for a named customer who has a second sale of the
 * product. Sold 10 at 5.00, cost 3.00 each. Test tenants `qa-w2565-<run>-*` only. Run with `npm run local:test:db`.
 */
import { randomUUID } from "crypto";
import { Test } from "@nestjs/testing";
import { AnalyticsService } from "../analytics/analytics.service";
import { AuditService } from "../audit/audit.service";
import { EntitlementsService } from "../billing/entitlements.service";
import { BookkeepingService } from "../bookkeeping/bookkeeping.service";
import { CreditNotesService } from "../credit-notes/credit-notes.service";
import { RouteFlowGateway } from "../gateways/routeflow.gateway";
import { NumberingService } from "../import/numbering.service";
import { PrismaService } from "../prisma/prisma.service";
import { applyPackIntroduction } from "../products/pack-intro-apply";
import { RegulatedLedgerService } from "../regulated/regulated-ledger.service";
import { InlineReturnsQuoteService } from "../returns/inline-returns-quote.service";
import { InlineReturnsService } from "../returns/inline-returns.service";
import { ReturnsService } from "../returns/returns.service";
import { CommissionEngineService } from "../sales-agents/commission-engine.service";
import { windowMarginOf } from "../sales-facts/product-margin";
import { SalesFactsService } from "../sales-facts/sales-facts.service";
import { SystemConfigService } from "../system-config/system-config.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { EncryptionService } from "./encryption.service";
import { IdempotencyService } from "./idempotency.service";
import { describeDb, requireLocalDatabaseUrl } from "./testing/db-spec";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);
const MARCH = ["2026-03-01", "2026-03-31"] as const;
const APRIL = ["2026-04-01", "2026-04-30"] as const;
const IN_MARCH = new Date("2026-03-20T12:00:00Z");
const IN_APRIL = new Date("2026-04-10T12:00:00Z");
// A memo made with products pins only a sale of the last 90 days, so those cases are dated from today.
const TODAY = new Date();
const day = (month: number, d: number) =>
  new Date(Date.UTC(TODAY.getUTCFullYear(), TODAY.getUTCMonth() + month, d))
    .toISOString()
    .slice(0, 10);
const THIS = [day(0, 1), day(1, 0)] as const;
const NEXT = [day(1, 1), day(2, 0)] as const;
const IN_NEXT = new Date(`${day(1, 10)}T12:00:00Z`);

describeDb("returned cost in the profit reports (W-2565, db)", () => {
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let creditNotes: CreditNotesService;
  let returns: ReturnsService;
  let inline: any;
  let books: BookkeepingService;
  let analytics: AnalyticsService;
  let excludeTobacco = false;
  const tenantIds: string[] = [];
  let seq = 0;

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();
    const anyMethod = new Proxy(
      {},
      { get: (_t, p) => (p === "then" || typeof p === "symbol" ? undefined : jest.fn()) },
    );
    const numbering = { reserveNext: jest.fn(async () => `N-W2565-${RUN}-${++seq}`) };
    const mod = await Test.createTestingModule({
      providers: [
        CreditNotesService,
        ReturnsService,
        RegulatedLedgerService,
        CommissionEngineService,
        AuditService,
        { provide: PrismaService, useValue: prisma },
        { provide: EntitlementsService, useValue: { hasFlag: jest.fn(async () => false) } },
        { provide: RouteFlowGateway, useValue: anyMethod },
        { provide: NumberingService, useValue: numbering },
      ],
    }).compile();
    creditNotes = mod.get(CreditNotesService);
    returns = mod.get(ReturnsService);
    const systemConfig = new SystemConfigService(
      prisma,
      new EncryptionService({ get: () => undefined } as any),
    );
    inline = Object.assign(Object.create(InlineReturnsService.prototype), {
      prisma,
      gateway: anyMethod,
      ledger: mod.get(RegulatedLedgerService),
      creditNotes,
      numbering,
      addonService: { hasAddon: async () => true },
      quoteService: new InlineReturnsQuoteService(prisma, systemConfig),
      idempotency: new IdempotencyService(),
    });
    const unused = {} as any;
    books = new BookkeepingService(prisma, unused, unused, unused, unused, unused);
    analytics = new AnalyticsService(
      prisma,
      { hasAddon: async () => excludeTobacco } as any,
      { get: async () => "true" } as any,
      unused,
    );
  }, 120_000);

  afterAll(async () => {
    const where = { where: { tenantId: { in: tenantIds } } };
    const swallow = () => undefined; // a failed cleanup must never mask a test's result
    for (const model of [
      "orderCreditNote",
      "returnItem",
      "return",
      "creditNoteItem",
      "invoicePayment",
      "creditNote",
      "invoiceItem",
      "invoice",
      "orderItem",
      "order",
      "stockMovement",
      "product",
      "customer",
      "user",
      "auditLog",
      "tenantConfig",
    ]) {
      await (prisma as any)[model].deleteMany(where).catch(swallow);
    }
    await prisma.tenant.deleteMany({ where: { id: { in: tenantIds } } }).catch(swallow);
    await prisma?.$disconnect();
  });

  type Line = {
    qty?: number;
    unitPrice?: number;
    taxRate?: number;
    boxes?: number;
    pieces?: number;
    unitsPerBox?: number;
    unitLabel?: string;
  };

  /** One business, one named customer, and an OLDER sale of the product in February (the "second sale"). */
  async function business(
    product: {
      cost?: number | null;
      unitsPerBox?: number;
      tobacco?: boolean;
      zone?: string;
      /** the second sale last month, inside the 90 days a memo made with products looks at */
      recent?: boolean;
    } = {},
  ) {
    const slug = assertTestTenant(`qa-w2565-${RUN}-${++seq}`, "returned-cost.db.spec.ts");
    const tenantId = (await prisma.tenant.create({ data: { slug, name: slug } })).id;
    tenantIds.push(tenantId);
    const db = prisma as any;
    if (product.zone) {
      await db.tenantConfig.create({ data: { tenantId, timezone: product.zone } });
    }
    const user = await db.user.create({
      data: { email: `${slug}@example.invalid`, username: slug, role: "CUSTOMER", tenantId },
    });
    const customerId: string = (
      await db.customer.create({
        data: { tenantId, userId: user.id, businessName: "acme", contactName: "acme" },
      })
    ).id;
    const productId: string = (
      await db.product.create({
        data: {
          tenantId,
          name: `Widget ${slug}`,
          unit: "each",
          pricePerUnit: 5,
          currentStock: 0,
          averageCost: product.cost === undefined ? 3 : product.cost,
          unitsPerBox: product.unitsPerBox,
          isTobacco: product.tobacco ?? false,
        },
      })
    ).id;
    const staff = {
      sub: user.id,
      username: "operator",
      role: "OPERATOR",
      status: "ACTIVE",
      forcePasswordChange: false,
      tenantId,
      tenantSlug: slug,
    } as any;
    const run = <T>(fn: () => Promise<T>) => tenantCtx.run(tenantId, fn) as Promise<T>;

    async function sale(issued: string, line: Line = {}) {
      const { qty = 10, unitPrice = 5, taxRate = 0, ...boxed } = line;
      const subtotal = qty * unitPrice;
      const taxAmount = Math.round(subtotal * taxRate * 100) / 100;
      const total = subtotal + taxAmount;
      const order = await db.order.create({
        data: {
          tenantId,
          customerId,
          orderNumber: `ORD-W2565-${RUN}-${++seq}`,
          subtotal,
          tax: taxAmount,
          total,
          status: "DELIVERED",
        },
      });
      const common = { tenantId, productId, qty, unitPrice, subtotal, ...boxed };
      const orderItem = await db.orderItem.create({
        data: { ...common, orderId: order.id, name: "Widget" },
      });
      const invoice = await db.invoice.create({
        data: {
          tenantId,
          customerId,
          orderId: order.id,
          invoiceNumber: `INV-W2565-${RUN}-${++seq}`,
          status: "SENT",
          issueDate: new Date(`${issued}T00:00:00Z`),
          subtotal,
          discount: 0,
          taxAmount,
          total,
        },
      });
      const item = await db.invoiceItem.create({
        data: {
          ...common,
          invoiceId: invoice.id,
          orderItemId: orderItem.id,
          description: "Widget",
          taxRate,
        },
      });
      return { orderId: order.id as string, invoiceId: invoice.id as string, itemId: item.id };
    }
    const second = await sale(product.recent ? day(-1, 10) : "2026-02-10");
    const stamp = async (creditNoteId: string, at: Date) => {
      await db.creditNote.update({ where: { id: creditNoteId }, data: { createdAt: at } });
      // the memo's tax is read by the return's own date: one moment for both
      await db.return.updateMany({
        where: { creditNoteId, refundedAt: { not: null } },
        data: { refundedAt: at },
      });
    };

    const refundedOn = (id: string, at: Date) =>
      db.return.update({ where: { id }, data: { refundedAt: at } });
    /** The customer paid the sale in cash: money can only be paid back on a paid sale. */
    const paid = async (s: { invoiceId: string }) => {
      const invoice = await db.invoice.findUniqueOrThrow({ where: { id: s.invoiceId } });
      await db.invoicePayment.create({
        data: {
          tenantId,
          invoiceId: invoice.id,
          amount: invoice.total,
          method: "CASH",
          status: "PAID",
        },
      });
      await db.invoice.update({ where: { id: invoice.id }, data: { status: "PAID" } });
    };
    /** A return paid back in cash on the order screen or the counter: captured, then paid. */
    async function cashBack(orderId: string, pieces: number, at: Date = IN_MARCH, reason?: string) {
      const ret = await withProducts(orderId, pieces, { refund: true, reason });
      await run(() => inline.refund(ret.id, { tender: "CASH", expectedAmount: pieces * 5 }, staff));
      await refundedOn(ret.id, at);
      return ret;
    }

    /** The return the Returns screen makes: created, received, refunded as credit (a memo naming the invoice). */
    async function standard(
      orderId: string,
      qty: number,
      opts: { at?: Date; restock?: boolean; method?: string } = {},
    ) {
      const made: any = await run(() =>
        returns.create(
          {
            orderId,
            reason: "EXCESS_ORDER",
            items: [{ productId, qty, restock: opts.restock ?? true }],
          },
          user.id,
          "OPERATOR",
        ),
      );
      await run(() => returns.approve(made.id));
      await run(() => returns.receive(made.id, user.id));
      await run(() =>
        returns.processRefund(made.id, { method: opts.method ?? "CREDIT_NOTE" } as any, staff),
      );
      const ret = await db.return.findUniqueOrThrow({ where: { id: made.id } });
      if (ret.creditNoteId) await stamp(ret.creditNoteId, opts.at ?? IN_MARCH);
      else if (ret.refundedAt) await refundedOn(ret.id, opts.at ?? IN_MARCH);
      return ret;
    }

    /** A credit memo made with products (no invoice named). */
    async function withProducts(
      orderId: string,
      pieces: number,
      opts: { at?: Date; reason?: string; anySale?: boolean; refund?: boolean } = {},
    ) {
      const made: any = await run(() =>
        inline.capture(
          {
            customerId,
            orderId,
            items: [
              {
                productId,
                qty: pieces,
                boxes: 0,
                pieces,
                ...(opts.reason ? { alreadyReturnedReason: opts.reason } : {}),
              },
            ],
            returnKey: `w2565-${RUN}-${++seq}`,
            resolution: opts.refund ? "REFUND" : "STORE_CREDIT",
            ...(opts.anySale ? {} : { sourceOrderId: orderId }),
          },
          staff,
        ),
      );
      const ret = await db.return.findUniqueOrThrow({ where: { id: made.id } });
      if (!opts.refund) await stamp(ret.creditNoteId, opts.at ?? IN_MARCH);
      return ret;
    }

    const profit = async ([from, to]: readonly [string, string] = MARCH) => {
      const r = await run(() => books.getProfitAndLoss(from, to));
      return {
        revenue: r.revenue,
        cogs: r.cogs,
        returned: r.returnedCost,
        profit: r.grossProfit,
      };
    };
    const margin = async ([from, to]: readonly [string, string] = MARCH) => {
      const r = await run(() => analytics.getGrossMarginTrend(from, to));
      return {
        revenue: r.revenue,
        cogs: r.cogs,
        returned: r.returnedCost,
        profit: r.grossProfit,
      };
    };
    /** The product's average cost from a day on. */
    const costFrom = (from: string, avgCostAfter: number) =>
      db.stockMovement.create({
        data: {
          tenantId,
          productId,
          type: "ADJUSTMENT",
          quantity: 0,
          avgCostAfter,
          effectiveAt: new Date(`${from}T00:00:00Z`),
        },
      });
    /** Sets "N per box" as the product save does. */
    const answerPack = (reading: "box" | "piece", to: number, costAnswer?: "box" | "piece") =>
      run(() =>
        prisma.tenantTransaction(async (tx) => {
          const data: Record<string, unknown> = { unitsPerBox: to };
          await applyPackIntroduction(tx as any, {
            tenantId,
            productId,
            from: null,
            to,
            reading,
            costAnswer,
            mayPinCost: true,
            data,
            actorId: null,
          });
          await tx.product.update({ where: { id: productId }, data });
        }),
      );
    const clearPack = () =>
      db.product.update({ where: { id: productId }, data: { unitsPerBox: null } });
    /** The product page's cost of sale for March. */
    const productCost = () =>
      run(async () => {
        const facts = new SalesFactsService(prisma);
        const { unitsPerBox } = await db.product.findUniqueOrThrow({ where: { id: productId } });
        const win = { gte: new Date("2026-03-01"), lt: new Date("2026-04-01") };
        const lines = await facts.productSaleFacts(tenantId, productId, { issueWindow: win });
        const cost = await facts.pieceCostLookup(tenantId, productId, win.gte, win.lt, unitsPerBox);
        const m = windowMarginOf(lines, unitsPerBox, cost, 0);
        return m.uncostedLines > 0 ? null : m.costOfSale;
      });
    return {
      db,
      tenantId,
      customerId,
      productId,
      second,
      staff,
      run,
      sale,
      standard,
      withProducts,
      paid,
      cashBack,
      profit,
      margin,
      costFrom,
      answerPack,
      clearPack,
      productCost,
    };
  }

  const figures = (revenue: number, cogs: number, returned: number, profit: number) => ({
    revenue,
    cogs,
    returned,
    profit,
  });

  it("a memo naming the invoice, 2 of 10 back: cost 24.00, profit 16.00; payments change nothing", async () => {
    const b = await business();
    const s = await b.sale("2026-03-05");
    const ret = await b.standard(s.orderId, 2);
    const memo = await b.db.creditNote.findUniqueOrThrow({ where: { id: ret.creditNoteId } });
    expect(memo.invoiceId).toBe(s.invoiceId);
    expect(await b.profit()).toEqual(figures(40, 24, 6, 16));
    expect(await b.margin()).toEqual(figures(40, 24, 6, 16));
    for (const [amount, status] of [
      [0, "PAID"],
      [20, "PAID"],
      [20, "VOID"],
    ] as const) {
      await b.db.invoicePayment.create({
        data: { tenantId: b.tenantId, invoiceId: s.invoiceId, amount, method: "CASH", status },
      });
    }
    expect(await b.profit()).toEqual(figures(40, 24, 6, 16));
    // the sale's month is unchanged by a memo of another month, and a window with no return is as before
    await b.db.creditNote.update({ where: { id: memo.id }, data: { createdAt: IN_APRIL } });
    expect(await b.profit()).toEqual(figures(50, 30, 0, 20));
    expect(await b.profit(APRIL)).toEqual(figures(-10, -6, 6, -4));
  }, 60_000);

  it("a memo made with products gives the same figures", async () => {
    const b = await business({ recent: true });
    const s = await b.sale(day(0, 1));
    const ret = await b.withProducts(s.orderId, 2, { at: TODAY });
    const memo = await b.db.creditNote.findUniqueOrThrow({ where: { id: ret.creditNoteId } });
    expect(memo.invoiceId).toBeNull();
    const item = await b.db.returnItem.findFirstOrThrow({ where: { returnId: ret.id } });
    expect(item.sourceInvoiceItemId).toBe(s.itemId);
    expect(await b.profit(THIS)).toEqual(figures(40, 24, 6, 16));
    expect(await b.margin(THIS)).toEqual(figures(40, 24, 6, 16));
  }, 60_000);

  it("everything back: cost 0.00, profit 0.00", async () => {
    const b = await business();
    const s = await b.sale("2026-03-05");
    await b.standard(s.orderId, 10);
    expect(await b.profit()).toEqual(figures(0, 0, 30, 0));
    expect(await b.margin()).toEqual(figures(0, 0, 30, 0));
  }, 60_000);

  it("damaged goods that did not go on the shelf stay a cost", async () => {
    const b = await business();
    const s = await b.sale("2026-03-05");
    await b.standard(s.orderId, 2, { restock: false });
    expect(await b.profit()).toEqual(figures(40, 30, 0, 10));
  }, 60_000);

  it("a voided memo, a cancelled or rejected return and an undone one leave the cost", async () => {
    for (const patch of [
      { memo: "VOID" },
      { status: "CANCELLED" },
      { status: "REJECTED" },
    ] as const) {
      const b = await business();
      const s = await b.sale("2026-03-05");
      const ret = await b.standard(s.orderId, 2);
      if ("memo" in patch) {
        await b.db.creditNote.update({
          where: { id: ret.creditNoteId },
          data: { status: patch.memo },
        });
      } else {
        await b.db.return.update({ where: { id: ret.id }, data: { status: patch.status } });
      }
      expect((await b.profit()).returned).toBe(0);
    }
    const b = await business({ recent: true });
    const s = await b.sale(day(0, 1));
    const ret = await b.withProducts(s.orderId, 2, { at: TODAY });
    await b.run(() => inline.cancel(ret.id, b.staff));
    expect(await b.profit(THIS)).toEqual(figures(50, 30, 0, 20));
  }, 120_000);

  it("two returns of 6 on a line of 10: the line gives 10 at most, the other 2 come off the other sale", async () => {
    const b = await business({ recent: true });
    const s = await b.sale(day(0, 1));
    await b.withProducts(s.orderId, 6, { at: TODAY });
    await b.withProducts(s.orderId, 6, { at: IN_NEXT, reason: `sent back again ${RUN}` });
    expect((await b.profit(THIS)).returned).toBe(18);
    // a month later: the 4 left on its line, and 2 pieces no sale line was stored for
    expect((await b.profit(NEXT)).returned).toBe(18);
    expect((await b.margin(NEXT)).returned).toBe(18);
    expect((await b.profit([THIS[0], NEXT[1]])).returned).toBe(36);
    // with no other sale to take them, the line stops at its 10
    await b.db.invoice.update({ where: { id: b.second.invoiceId }, data: { status: "VOID" } });
    expect((await b.profit(NEXT)).returned).toBe(12);
    expect((await b.profit([THIS[0], NEXT[1]])).returned).toBe(30);
  }, 60_000);

  it("one memo over two sales costed 2.00 and 3.00 takes out 34.00", async () => {
    const b = await business({ recent: true });
    await b.costFrom("2000-01-01", 2);
    await b.costFrom(day(0, 1), 3);
    const s = await b.sale(day(0, 1));
    await b.withProducts(s.orderId, 12, { at: TODAY, anySale: true });
    expect((await b.profit(THIS)).returned).toBe(34);
  }, 60_000);

  it("12 back over two sales, then the other 8 a month later: 36.00 then 24.00", async () => {
    const b = await business({ recent: true });
    const s = await b.sale(day(0, 1));
    await b.withProducts(s.orderId, 12, { at: TODAY, anySale: true });
    await b.withProducts(s.orderId, 8, {
      at: IN_NEXT,
      anySale: true,
      reason: `the rest ${RUN}`,
    });
    expect((await b.profit(THIS)).returned).toBe(36);
    expect((await b.profit(NEXT)).returned).toBe(24);
  }, 60_000);

  it.each(["box", "piece"] as const)(
    "a pack size answered later (%s) leaves the month as it was: 6.00",
    async (reading) => {
      const b = await business();
      const s = await b.sale("2026-03-05");
      await b.standard(s.orderId, 2);
      expect((await b.profit()).returned).toBe(6);
      await b.answerPack(reading, 12);
      expect((await b.profit()).returned).toBe(6);
    },
    60_000,
  );

  describe("W-3321: the cost of a sale around the product's first box size", () => {
    const FOUR_BOXES = { qty: 20, boxes: 4, pieces: 0, unitsPerBox: 5 };
    type B = Awaited<ReturnType<typeof business>>;
    const sell = (b: B, line: Line) => b.sale("2026-03-05", line);
    // The product page leaves a line out (null) when it cannot tell boxes from pieces, as before.
    const cases: [string, number, number | null, (b: B) => Promise<unknown>, number?][] = [
      [
        "Boxes, then 4 boxes typed",
        200,
        200,
        async (b) => {
          await b.costFrom("2026-01-01", 50);
          await b.answerPack("box", 5);
          await sell(b, FOUR_BOXES);
        },
      ],
      [
        "Boxes, then a plain line of 4",
        200,
        null,
        async (b) => {
          await b.costFrom("2026-01-01", 50);
          await b.answerPack("box", 5);
          await sell(b, { qty: 4, unitsPerBox: 5 });
        },
      ],
      [
        "4 sold, then Boxes",
        200,
        null,
        async (b) => {
          await b.costFrom("2026-01-01", 50);
          await sell(b, { qty: 4 });
          await b.answerPack("box", 5);
        },
      ],
      [
        "two prices around the sale, then Boxes",
        200,
        null,
        async (b) => {
          await b.costFrom("2026-01-01", 50);
          await sell(b, { qty: 4 });
          await b.costFrom("2026-03-10", 100);
          await b.answerPack("box", 5);
        },
      ],
      [
        "4 sold, then Boxes with the cost for a piece",
        200,
        null,
        async (b) => {
          await b.costFrom("2026-01-01", 10);
          await sell(b, { qty: 4 });
          await b.answerPack("box", 5, "piece");
        },
      ],
      [
        "4 singles, then Pieces with the cost for a box",
        40,
        null,
        async (b) => {
          await b.costFrom("2026-01-01", 50);
          await sell(b, { qty: 4 });
          await b.answerPack("piece", 5, "box");
        },
        50,
      ],
      [
        "Pieces with the cost for a box, then 4 boxes",
        200,
        200,
        async (b) => {
          await b.costFrom("2026-01-01", 50);
          await b.answerPack("piece", 5, "box");
          await sell(b, FOUR_BOXES);
        },
        50,
      ],
      [
        "4 singles, then Pieces",
        40,
        null,
        async (b) => {
          await b.costFrom("2026-01-01", 10);
          await sell(b, { qty: 4 });
          await b.answerPack("piece", 5);
        },
      ],
      [
        "never a size",
        40,
        40,
        async (b) => {
          await b.costFrom("2026-01-01", 10);
          await sell(b, { qty: 4 });
        },
      ],
      [
        "4 sold, Boxes, size removed",
        200,
        200,
        async (b) => {
          await b.costFrom("2026-01-01", 50);
          await sell(b, { qty: 4 });
          await b.answerPack("box", 5);
          await b.clearPack();
        },
      ],
      [
        "Boxes, size removed, then 4 singles",
        40,
        40,
        async (b) => {
          await b.costFrom("2026-01-01", 50);
          await b.answerPack("box", 5);
          await b.clearPack();
          await sell(b, { qty: 4 });
        },
      ],
      [
        "4 sold, Boxes, size removed, Pieces at 10",
        200,
        null,
        async (b) => {
          await b.costFrom("2026-01-01", 50);
          await sell(b, { qty: 4 });
          await b.answerPack("box", 5);
          await b.clearPack();
          await b.answerPack("piece", 10);
        },
      ],
    ];
    cases.push(
      [
        "Boxes, 4 boxes, size removed, Boxes at 5 again",
        200,
        200,
        async (b) => {
          await b.costFrom("2026-01-01", 50);
          await b.answerPack("box", 5);
          await sell(b, FOUR_BOXES);
          await b.clearPack();
          await b.answerPack("box", 5);
        },
      ],
      [
        "a size from the start, 4 boxes, size removed, then Boxes at 5",
        200,
        200,
        async (b) => {
          await b.costFrom("2026-01-01", 10);
          await sell(b, FOUR_BOXES);
          await b.answerPack("box", 5);
        },
        10,
      ],
      [
        "a dozen by its label at 50 each, then Boxes at 12",
        600,
        null,
        async (b) => {
          await b.costFrom("2026-01-01", 50);
          await sell(b, { qty: 12, unitsPerBox: 12, unitLabel: "Dozen" });
          await b.answerPack("box", 12);
        },
      ],
    );
    it.each(cases)(
      "%s: %d on the profit report and the margin card, %s on the product page",
      async (_name, right, page, story, cost) => {
        const b = await business({ cost: cost ?? 50 });
        await story(b);
        expect([(await b.profit()).cogs, (await b.margin()).cogs, await b.productCost()]).toEqual([
          right,
          right,
          page,
        ]);
      },
      60_000,
    );

    it("a size from the start: 200, and still 200 after 5 becomes 10; a line with no stored size stays 40", async () => {
      const b = await business({ cost: 10, unitsPerBox: 5 });
      await b.costFrom("2026-01-01", 10);
      await sell(b, { qty: 4, unitsPerBox: 5 });
      expect((await b.profit()).cogs).toBe(200);
      await b.db.product.update({ where: { id: b.productId }, data: { unitsPerBox: 10 } });
      expect((await b.profit()).cogs).toBe(200);
      const bare = await business({ cost: 10, unitsPerBox: 5 });
      await bare.costFrom("2026-01-01", 10);
      await sell(bare, { qty: 4 });
      expect((await bare.profit()).cogs).toBe(40);
    }, 60_000);

    it("one box back of the four gives back 50, what the sale was charged for it", async () => {
      const b = await business({ cost: 50 });
      await b.costFrom("2026-01-01", 50);
      await b.answerPack("box", 5);
      const s = await sell(b, FOUR_BOXES);
      await b.standard(s.orderId, 5);
      expect((await b.profit()).returned).toBe(50);
    }, 60_000);
  });

  it("goods sold over 90 days ago cost what their sale cost, not the newest order's: 6.00", async () => {
    const b = await business();
    await b.sale("2026-03-05");
    // the customer's newest order, on which the memo hangs, never held the product
    const newest = await b.db.order.create({
      data: {
        tenantId: b.tenantId,
        customerId: b.customerId,
        orderNumber: `ORD-W2565-${RUN}-${++seq}`,
        subtotal: 0,
        tax: 0,
        total: 0,
        status: "DELIVERED",
      },
    });
    const ret = await b.withProducts(newest.id, 2, { anySale: true });
    const item = await b.db.returnItem.findFirstOrThrow({ where: { returnId: ret.id } });
    expect([item.sourceInvoiceItemId, item.sourceOrderId]).toEqual([null, null]);
    expect((await b.profit()).returned).toBe(6);
  }, 60_000);

  it("an old invoice's goods cost their own sale, and leave the newer one: 20.00 then 30.00", async () => {
    const b = await business({ recent: true }); // the newer sale: last month, cost 3.00
    await b.costFrom("2000-01-01", 2);
    await b.costFrom(day(-2, 1), 3);
    const old = await b.sale(day(-5, 10));
    // the form lists the old invoice's lines; the save matches 90 days, so it stores no sale
    await b.withProducts(old.orderId, 10, { at: TODAY });
    expect((await b.profit(THIS)).returned).toBe(20);
    await b.withProducts(b.second.orderId, 10, { at: IN_NEXT, reason: `the newer ones ${RUN}` });
    expect((await b.profit(NEXT)).returned).toBe(30);
  }, 60_000);

  it("an invoice voided and the order billed again still takes 6.00; not billed again, 0.00", async () => {
    const b = await business({ recent: true });
    const s = await b.sale(day(0, 1));
    await b.withProducts(s.orderId, 2, { at: TODAY });
    const old = await b.db.invoice.findUniqueOrThrow({
      where: { id: s.invoiceId },
      include: { items: true },
    });
    await b.db.invoice.update({ where: { id: s.invoiceId }, data: { status: "VOID" } });
    expect((await b.profit(THIS)).returned).toBe(0);
    const { id, items, createdAt, updatedAt, ...invoice } = old;
    const again = await b.db.invoice.create({
      data: { ...invoice, invoiceNumber: `INV-W2565-${RUN}-${++seq}` },
    });
    const { id: _line, invoiceId, createdAt: _at, ...line } = items[0];
    await b.db.invoiceItem.create({ data: { ...line, invoiceId: again.id } });
    expect((await b.profit(THIS)).returned).toBe(6);
  }, 60_000);

  it("pieces never billed take no cost back: 4 back, 1 never billed, 9.00", async () => {
    const b = await business();
    const s = await b.sale("2026-03-05");
    const ret = await b.standard(s.orderId, 4);
    await b.db.returnItem.updateMany({ where: { returnId: ret.id }, data: { neverBilledQty: 1 } });
    expect((await b.profit()).returned).toBe(9);
  }, 60_000);

  it("boxed: a line split in boxes and pieces gives back 6.00", async () => {
    const b = await business({ cost: 0.5, unitsPerBox: 12 });
    const s = await b.sale("2026-03-05", {
      qty: 24,
      unitPrice: 12,
      boxes: 2,
      pieces: 0,
      unitsPerBox: 12,
    });
    await b.standard(s.orderId, 12);
    expect((await b.profit()).returned).toBe(6);
  }, 60_000);

  it("boxed: an old unsplit box line gives back the share it was charged, 0.50", async () => {
    const b = await business({ cost: 0.5, unitsPerBox: 12 });
    const s = await b.sale("2026-03-05", { qty: 2 });
    await b.withProducts(s.orderId, 12);
    // the stock record holds one box of 12 pieces; the report charged the line 2 x 0.50
    expect((await b.profit()).returned).toBe(0.5);
  }, 60_000);

  it("a taxed sale: cost and profit read as without tax", async () => {
    const b = await business();
    const s = await b.sale("2026-03-05", { taxRate: 0.083 });
    const ret = await b.standard(s.orderId, 2);
    const memo = await b.db.creditNote.findUniqueOrThrow({ where: { id: ret.creditNoteId } });
    expect(Number(memo.amount)).toBe(10.83);
    expect(await b.profit()).toEqual(figures(40, 24, 6, 16));
  }, 60_000);

  it("the month is the credit memo's in the business's time zone: 02:00Z on 1 April is March in Chicago", async () => {
    const b = await business({ zone: "America/Chicago" });
    const s = await b.sale("2026-03-05");
    await b.standard(s.orderId, 2, { at: new Date("2026-04-01T02:00:00Z") });
    expect(await b.profit()).toEqual(figures(40, 24, 6, 16));
    expect((await b.margin()).returned).toBe(6);
    expect((await b.profit(APRIL)).returned).toBe(0);
  }, 60_000);

  it("a cash refund with no memo, 2 of 10 back: cost 24.00, profit 16.00", async () => {
    const b = await business();
    const s = await b.sale("2026-03-05");
    await b.paid(s);
    const ret = await b.standard(s.orderId, 2, { method: "EXTERNAL_REFUND" });
    expect(ret.creditNoteId).toBeNull();
    expect(await b.profit()).toEqual(figures(40, 24, 6, 16));
    expect(await b.margin()).toEqual(figures(40, 24, 6, 16));
    excludeTobacco = true; // the product is not tobacco: the switch changes nothing
    try {
      expect((await b.margin()).returned).toBe(6);
    } finally {
      excludeTobacco = false;
    }
  }, 60_000);

  it("a cash refund counts in the month the money went back, business time: 02:00Z on 1 April is March", async () => {
    const b = await business({ zone: "America/Chicago" });
    const s = await b.sale("2026-02-05");
    await b.paid(s);
    await b.standard(s.orderId, 2, {
      method: "EXTERNAL_REFUND",
      at: new Date("2026-04-01T02:00:00Z"),
    });
    expect((await b.profit()).returned).toBe(6);
    expect((await b.profit(APRIL)).returned).toBe(0);
    expect((await b.profit(["2026-02-01", "2026-02-28"])).returned).toBe(0);
  }, 60_000);

  it("a cash refund on the order screen takes the cost of the sale the goods came from: 6.00", async () => {
    const b = await business({ recent: true });
    const s = await b.sale(day(0, 1));
    await b.paid(s);
    await b.cashBack(s.orderId, 2, TODAY);
    expect(await b.profit(THIS)).toEqual(figures(40, 24, 6, 16));
  }, 60_000);

  it("a refund not yet paid, goods not put back, and money without goods leave the cost", async () => {
    const b = await business({ recent: true });
    const s = await b.sale(day(0, 1));
    await b.paid(s);
    await b.withProducts(s.orderId, 2, { refund: true });
    await b.standard(s.orderId, 2, { restock: false, method: "EXTERNAL_REFUND", at: TODAY });
    await b.db.creditNote.create({
      data: {
        tenantId: b.tenantId,
        customerId: b.customerId,
        creditNoteNumber: `CN-W2718-${RUN}-${++seq}`,
        amount: 5,
        reason: "goodwill",
      },
    });
    await b.db.invoicePayment.updateMany({
      where: { invoiceId: s.invoiceId },
      data: { status: "VOID" },
    });
    expect((await b.profit(THIS)).returned).toBe(0);
    expect((await b.profit(THIS)).cogs).toBe(30);
  }, 60_000);

  it("a cash refund and a later memo on one line never take more than it billed: 18.00 then 12.00", async () => {
    const b = await business({ recent: true });
    const s = await b.sale(day(0, 1));
    await b.paid(s);
    await b.cashBack(s.orderId, 6, TODAY);
    await b.withProducts(s.orderId, 6, { at: IN_NEXT, reason: `sent back again ${RUN}` });
    await b.db.invoice.update({ where: { id: b.second.invoiceId }, data: { status: "VOID" } });
    expect((await b.profit(THIS)).returned).toBe(18);
    expect((await b.profit(NEXT)).returned).toBe(12);
  }, 60_000);

  it("boxed and taxed sales refunded in cash read as with a memo: 6.00", async () => {
    const boxed = await business({ cost: 0.5, unitsPerBox: 12 });
    const s = await boxed.sale("2026-03-05", {
      qty: 24,
      unitPrice: 12,
      boxes: 2,
      pieces: 0,
      unitsPerBox: 12,
    });
    await boxed.paid(s);
    await boxed.standard(s.orderId, 12, { method: "EXTERNAL_REFUND" });
    expect((await boxed.profit()).returned).toBe(6);

    const taxed = await business();
    const t = await taxed.sale("2026-03-05", { taxRate: 0.083 });
    await taxed.paid(t);
    await taxed.standard(t.orderId, 2, { method: "EXTERNAL_REFUND" });
    expect(await taxed.profit()).toEqual(figures(40, 24, 6, 16));
  }, 60_000);

  it("tobacco left out of analytics takes no tobacco cost back there; the profit report counts it", async () => {
    const b = await business({ tobacco: true });
    const s = await b.sale("2026-03-05");
    await b.standard(s.orderId, 2);
    excludeTobacco = true;
    try {
      expect(await b.margin()).toMatchObject({ cogs: 0, returned: 0 });
    } finally {
      excludeTobacco = false;
    }
    expect((await b.profit()).returned).toBe(6);
  }, 60_000);

  it("a product with no stored cost takes 0.00 back", async () => {
    const b = await business({ cost: null });
    const s = await b.sale("2026-03-05");
    await b.standard(s.orderId, 2);
    expect(await b.profit()).toEqual(figures(40, 0, 0, 40));
  }, 60_000);
});
