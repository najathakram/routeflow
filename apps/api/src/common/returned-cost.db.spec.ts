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
import { RegulatedLedgerService } from "../regulated/regulated-ledger.service";
import { InlineReturnsQuoteService } from "../returns/inline-returns-quote.service";
import { InlineReturnsService } from "../returns/inline-returns.service";
import { ReturnsService } from "../returns/returns.service";
import { CommissionEngineService } from "../sales-agents/commission-engine.service";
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
  };

  /** One business, one named customer, and an OLDER sale of the product in February (the "second sale"). */
  async function business(
    product: {
      cost?: number | null;
      unitsPerBox?: number;
      tobacco?: boolean;
      zone?: string;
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
    await sale("2026-02-10");
    const stamp = async (creditNoteId: string, at: Date) => {
      await db.creditNote.update({ where: { id: creditNoteId }, data: { createdAt: at } });
      // the memo's tax is read by the return's own date: one moment for both
      await db.return.updateMany({
        where: { creditNoteId, refundedAt: { not: null } },
        data: { refundedAt: at },
      });
    };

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
      return ret;
    }

    /** A credit memo made with products (no invoice named). */
    async function withProducts(
      orderId: string,
      pieces: number,
      opts: { at?: Date; reason?: string } = {},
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
            resolution: "STORE_CREDIT",
            sourceOrderId: orderId,
          },
          staff,
        ),
      );
      const ret = await db.return.findUniqueOrThrow({ where: { id: made.id } });
      await stamp(ret.creditNoteId, opts.at ?? IN_MARCH);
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
    return { db, tenantId, productId, staff, run, sale, standard, withProducts, profit, margin };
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
    const b = await business();
    const s = await b.sale("2026-03-05");
    const ret = await b.withProducts(s.orderId, 2);
    const memo = await b.db.creditNote.findUniqueOrThrow({ where: { id: ret.creditNoteId } });
    expect(memo.invoiceId).toBeNull();
    expect(await b.profit()).toEqual(figures(40, 24, 6, 16));
    expect(await b.margin()).toEqual(figures(40, 24, 6, 16));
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
    const b = await business();
    const s = await b.sale("2026-03-05");
    const ret = await b.withProducts(s.orderId, 2);
    await b.run(() => inline.cancel(ret.id, b.staff));
    expect(await b.profit()).toEqual(figures(50, 30, 0, 20));
  }, 120_000);

  it("two returns of 6 on a line of 10, the second memo a month later: 18.00 then 12.00", async () => {
    const b = await business();
    const s = await b.sale("2026-03-05");
    await b.withProducts(s.orderId, 6);
    await b.withProducts(s.orderId, 6, { at: IN_APRIL, reason: `sent back again ${RUN}` });
    expect((await b.profit()).returned).toBe(18);
    expect((await b.profit(APRIL)).returned).toBe(12);
    expect((await b.margin(APRIL)).returned).toBe(12);
    expect((await b.profit(["2026-03-01", "2026-04-30"])).returned).toBe(30);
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

  it("a cash refund with no memo keeps the cost", async () => {
    const b = await business();
    const s = await b.sale("2026-03-05");
    await b.db.invoicePayment.create({
      data: {
        tenantId: b.tenantId,
        invoiceId: s.invoiceId,
        amount: 50,
        method: "CASH",
        status: "PAID",
      },
    });
    await b.db.invoice.update({ where: { id: s.invoiceId }, data: { status: "PAID" } });
    await b.standard(s.orderId, 2, { method: "EXTERNAL_REFUND" });
    expect((await b.profit()).returned).toBe(0);
    expect((await b.profit()).cogs).toBe(30);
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
