/**
 * W-3683 (money), real Postgres: the total an order edit asks the server for is the total the Save then stores. Every row
 * asks (no table of the database may change), saves a COPY of the same body, and compares the answer with the stored
 * order and lines. The figures in the names are hand sums; "master"/"#6247" in the ruling is what a page showed instead.
 * SAFETY: one throwaway `qa-w3683-*` tenant (`assertTestTenant` in `buildOrderStockWorld`), wiped in `afterAll`.
 */
jest.mock("../invoices/invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({ getOrGenerate: jest.fn() })),
}));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));

import { AsyncLocalStorage } from "node:async_hooks";
import { ForbiddenException, INestApplication, Logger } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { sumSignedMoney } from "@routeflow/pricing";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import request from "supertest";
import { AuditService } from "../audit/audit.service";
import { EntitlementsService } from "../billing/entitlements.service";
import { FeatureConfigService } from "../billing/feature-config.service";
import { FeatureConfigStore } from "../billing/feature-config.store";
import { FeatureOverrideService } from "../billing/feature-override.service";
import { PlanCatalogService } from "../billing/plan-catalog.service";
import { BuyerController } from "../buyer/buyer.controller";
import { BuyerJwtAuthGuard } from "../buyer/guards/buyer-jwt-auth.guard";
import { BuyerSellerContextGuard } from "../buyer/guards/buyer-seller-context.guard";
import { JwtAuthGuard } from "../auth/guards/jwt-auth.guard";
import { EncryptionService } from "../common/encryption.service";
import { buildGlobalValidationPipe } from "../common/global-validation-pipe";
import { describeDb, waitForBlockedSession } from "../common/testing/db-spec";
import { listenOnLoopback } from "../common/testing/listen-loopback";
import { NumberingService } from "../import/numbering.service";
import { buildOrderStockWorld } from "../inventory/testing/order-stock-world";
import { INVOICE_EDIT_MOVES_STOCK_KEY } from "../invoices/invoice-led";
import { InvoicesService } from "../invoices/invoices.service";
import { UpdateFromOrderService } from "../invoices/update-from-order";
import { PrismaService } from "../prisma/prisma.service";
import { CommissionEngineService } from "../sales-agents/commission-engine.service";
import { SystemConfigService } from "../system-config/system-config.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { attachLineEditModes } from "./delivered-line-facts";
import { isRawLockTimeout } from "./merge-contention";
import { saveNotesAlone, type NotesEdit } from "./note-alone";
import { askEditTotal } from "./order-edit-total";
import { orderStockReference } from "./order-stock";
import { OrdersController } from "./orders.controller";
import { OrdersService } from "./orders.service";

type Row = Record<string, any>;
const deal = (type: string, value: number, minQty: number | null, over: Row = {}) => [
  { id: type, type, value, minQty, scope: "ALL", category: null, productIds: [], ...over },
];
const BUY2GET1 = deal("BUY_N_GET_M", 1, 2);
const BUY5GET1 = deal("BUY_N_GET_M", 1, 5);
/** 10 % off from 12 pieces. */
const BREAK12 = deal("QTY_BREAK", 10, 12);
const TAX = "8.25";
const BOX = 12;
const boxes = (n: number, unitPrice: number, over: Row = {}): Row => ({
  qty: n * BOX,
  boxes: n,
  pieces: 0,
  unitsPerBox: BOX,
  unitPrice,
  ...over,
});

/** The order page's own entries; its tests (page.edit-total, note-only-line) prove that its question and its Save send them. */
const table = (path: string): { products?: Row; lines: Record<string, Row>; rows: Row[] } =>
  JSON.parse(readFileSync(join(__dirname, path), "utf8"));
const PRICE_ALONE = table("price-alone.table.json");
const PAGE = table("note-only-line.table.json");

describeDb("W-3683: the answer is what the Save stores", () => {
  let w: Awaited<ReturnType<typeof buildOrderStockWorld>>;
  let T: { tenantId: string };
  let buyer: any;
  let stranger: any;
  let invoices: any;
  let gateway: Row;
  const state = { promos: [] as any[], taxRate: null as string | null };
  let seq = 0;

  beforeAll(async () => {
    Logger.overrideLogger(false);
    w = await buildOrderStockWorld("w3683", "order-edit-total.db.spec.ts");
    T = { tenantId: w.tenantId };
    buyer = { ...w.jwt, role: "CUSTOMER" };
    const any: any = new Proxy(
      {},
      { get: (_t, p) => (p === "then" || typeof p === "symbol" ? undefined : jest.fn()) },
    );
    gateway = {
      emitOrderStatusChanged: jest.fn(),
      emitOrderCreated: jest.fn(),
      emitInvoiceUpdated: jest.fn(),
    };
    const config = {
      get: async (key: string) => (/tax/i.test(key) ? state.taxRate : null),
      getAll: async () => ({}),
    };
    invoices = Object.assign(Object.create(InvoicesService.prototype), {
      prisma: w.prisma,
      creditNotes: {
        settleOrderCreditsInTx: async () => ({ applied: 0, unapplied: 0 }),
        autoApplyOldestCreditsInTx: async () => ({ applied: 0, invoiceStatus: null }),
        releaseInvoiceCreditsInTx: async () => [],
      },
      authority: { can: async () => false },
      entitlements: { hasFlag: async () => false },
      ledger: any,
      gateway,
      systemConfig: config,
      numbering: new NumberingService(w.prisma),
      sellingRestrictions: { assertLinesSellable: async () => undefined },
      authGuard: {
        assertAuthorizedOrThrow: async () => undefined,
        checkAuthorized: async () => ({ blocked: [] }),
      },
      commissionEngine: {
        syncInvoiceCommissionSafe: async () => undefined,
        syncOrderInvoices: async () => undefined,
      },
      logger: new Logger("w3683"),
    });
    Object.assign(w.orders, {
      gateway,
      invoicesService: invoices,
      saveNotesAlone: (edit: NotesEdit) => saveNotesAlone(w.prisma, edit),
      fromOrder: new UpdateFromOrderService(w.prisma as any, invoices),
      systemConfig: config,
      promotionsService: { activeForCatalog: async () => state.promos },
      oversellReader: { read: async () => ({ allowOversell: true }) },
    });
    const other = await w.prisma.user.create({
      data: {
        email: `o-${w.slug}@example.invalid`,
        username: `o-${w.slug}`,
        role: "CUSTOMER",
        ...T,
      },
    });
    await w.prisma.customer.create({
      data: { userId: other.id, businessName: "Acme two", contactName: "Acme two", ...T },
    });
    stranger = { ...w.jwt, sub: other.id, role: "CUSTOMER" };
  }, 120_000);
  /** A plan of this spec's own for the tenant: without one no plan flag can be read, let alone kept. */
  const planned = async () => {
    const { id } = await w.prisma.planVersion.create({
      data: {
        version: 1_900_000_000 + Math.floor(Math.random() * 99_999_999),
        notes: "order-edit-total.db.spec.ts (spec-owned, deleted at its end)",
        definitions: {
          create: ["STARTER", "GROWTH", "SCALE"].map((planKey) => ({
            planKey,
            name: planKey,
            isCustom: false,
            featureFlags: ["flag.sales_agents", "flag.units_v1"],
          })),
        },
      },
    });
    await w.prisma.tenant.update({ where: { id: w.tenantId }, data: { planVersionId: id } });
    return async () => {
      await w.prisma.tenant.update({ where: { id: w.tenantId }, data: { planVersionId: null } });
      await w.prisma.planDefinition.deleteMany({ where: { planVersionId: id } });
      await w.prisma.planVersion.delete({ where: { id } });
    };
  };
  afterAll(async () => {
    await w?.prisma.invoicePayment.deleteMany({ where: T });
    await w?.prisma.productUnit.deleteMany({ where: T });
    await w?.prisma.orderItem.deleteMany({ where: T });
    await w?.prisma.orderRevision.deleteMany({ where: T });
    await w?.prisma.deliveryMutation.deleteMany({ where: T });
    await w?.prisma.order.deleteMany({ where: T });
    await w?.prisma.routeRunStop.deleteMany({ where: T });
    await w?.prisma.routeRun.deleteMany({ where: T });
    await w?.prisma.routeStop.deleteMany({ where: T });
    await w?.prisma.route.deleteMany({ where: T });
    await w?.prisma.driver.deleteMany({ where: T });
    await w?.prisma.invoiceItem.deleteMany({ where: { invoice: T } });
    await w?.prisma.invoice.deleteMany({ where: T });
    await w?.cleanup();
  }, 120_000);
  beforeEach(async () => {
    state.promos = [];
    state.taxRate = null;
    w.orders.oversellReader = { read: async () => ({ allowOversell: true }) };
    await w.prisma.customer.update({
      where: { id: w.customerId },
      data: { creditLimit: null, isTaxExempt: false },
    });
    jest.clearAllMocks();
  });

  /** `product` = fields of the product that differ from a 10.00 single. */
  const product = async (data: Row = {}, stock = 100_000) => {
    const id = await w.product(`p${++seq}`, stock);
    await w.prisma.product.update({ where: { id }, data: { pricePerUnit: 10, ...data } });
    return id;
  };
  /** An order as it stands: `lines` in their stored shape (a price without free units is a plain line). */
  const sell = async (lines: Row[], order: Row = {}) => {
    const rows = lines.map((l, i) => ({
      priceType: "STANDARD",
      position: i,
      subtotal: sumSignedMoney([l.unitPrice * ((l.boxes ?? l.qty) - (l.promoFreeUnits ?? 0))]),
      createdAt: new Date(Date.now() - (lines.length + 1 - i) * 60_000),
      ...l,
      ...T,
    }));
    const subtotal = sumSignedMoney(rows.map((r) => r.subtotal));
    const o = await w.prisma.order.create({
      data: {
        ...T,
        customerId: w.customerId,
        orderNumber: `ORD-${w.slug}-${++seq}`,
        status: "PENDING",
        subtotal,
        total: subtotal,
        ...order,
      } as any,
    });
    await w.prisma.orderItem.createManyAndReturn({
      data: rows.map((r) => ({ ...r, orderId: o.id })) as any,
    });
    return o.id;
  };
  const linesOf = (orderId: string) =>
    w.prisma.orderItem.findMany({
      where: { orderId, status: { not: "CANCELLED" } },
      orderBy: [{ position: "asc" }, { createdAt: "asc" }, { id: "asc" }],
    });
  /** Bills whole lines of an order on an invoice of its own. */
  const bill = async (orderId: string, lineIds: string[], over: Row = {}) => {
    const lines = (await linesOf(orderId)).filter((l) => lineIds.includes(l.id));
    const subtotal = sumSignedMoney(lines.map((l) => Number(l.subtotal)));
    const inv = await w.prisma.invoice.create({
      data: {
        ...T,
        customerId: w.customerId,
        orderId,
        invoiceNumber: `INV-${w.slug}-${++seq}`,
        status: "DRAFT",
        subtotal,
        total: subtotal,
        issueDate: new Date(),
        items: {
          create: lines.map((l) => ({
            ...T,
            orderItemId: l.id,
            productId: l.productId,
            description: "goods",
            qty: l.qty,
            unitPrice: l.unitPrice,
            subtotal: l.subtotal,
          })),
        },
        ...over,
      } as any,
    });
    for (const l of lines)
      await w.prisma.orderItem.update({ where: { id: l.id }, data: { invoicedQty: l.qty } });
    return inv;
  };

  /** Cash on an invoice. */
  const pay = async (invoiceId: string, amount = 5) => {
    await w.prisma.invoicePayment.create({
      data: { ...T, invoiceId, amount, method: "CASH", status: "PAID" } as any,
    });
    await w.prisma.invoice.update({ where: { id: invoiceId }, data: { status: "PARTIAL" } });
  };

  /** Every table of the database, one hash each. */
  const everything = async () => {
    const tables = await w.prisma.$queryRawUnsafe<{ t: string }[]>(
      `SELECT table_name AS t FROM information_schema.tables
       WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY 1`,
    );
    return w.prisma.$queryRawUnsafe(
      tables
        .map(
          ({ t }) =>
            `SELECT '${t}' AS t, count(*)::int AS n, md5(coalesce(string_agg(x::text, '|' ORDER BY x::text), '')) AS h FROM "${t}" x`,
        )
        .join(" UNION ALL ") + " ORDER BY 1",
    );
  };
  const copy = (body: Row): any => JSON.parse(JSON.stringify(body));
  const ask = (orderId: string, body: Row, user: any = w.jwt) =>
    w.inTenant(() => askEditTotal(w.orders, orderId, copy(body), user));
  /** An ask that must leave every table and every screen as it was. */
  const quietAsk = async (orderId: string, body: Row, user: any = w.jwt) => {
    const before = await everything();
    const answer = await ask(orderId, body, user);
    expect(await everything()).toEqual(before);
    for (const emit of Object.values(gateway)) expect(emit).not.toHaveBeenCalled();
    return answer;
  };
  const save = (orderId: string, body: Row, user: any = w.jwt): Promise<any> =>
    w.inTenant(() =>
      user.role === "CUSTOMER"
        ? w.orders.updateOrderItems(orderId, copy(body), user, { buyerLineIds: true })
        : w.orders.updateOrderItems(orderId, copy(body), user),
    );
  const stored = async (orderId: string) => {
    const o = await w.prisma.order.findUniqueOrThrow({ where: { id: orderId } });
    const lines = await linesOf(orderId);
    return {
      subtotal: Number(o.subtotal),
      tax: Number(o.tax),
      categoryTax: sumSignedMoney(lines.map((l) => Number(l.categoryTaxAmount))),
      shippingFee: Number(o.shippingFee),
      discount: Number(o.discountAmount),
      total: Number(o.total),
      lines: lines.map((l) => ({
        productId: l.productId,
        qty: Number(l.qty),
        freeUnits: l.promoFreeUnits ?? 0,
        unitPrice: Number(l.unitPrice),
        subtotal: Number(l.subtotal),
      })),
    };
  };
  const noIds = ({ lines, ...head }: Row) => ({
    ...head,
    lines: lines.map(({ id: _id, ...l }: Row) => l),
  });
  /** Ask, save a copy, compare; the answer comes back for the hand sum. */
  const askThenSave = async (orderId: string, body: Row, user: any = w.jwt) => {
    const answer = await quietAsk(orderId, body, user);
    await save(orderId, body, user);
    expect(noIds(answer)).toEqual(await stored(orderId));
    return answer;
  };

  describe("the office", () => {
    beforeEach(() => {
      state.taxRate = TAX;
    });
    /** 6 at 10.00 with 1 free, 50.00. */
    const six = async (productNow: Row = {}) => {
      const p = await product(productNow);
      const o = await sell([
        { productId: p, qty: 6, unitPrice: 10, promoFreeUnits: 1, priceType: "PROMO" },
      ]);
      return { o, p, id: (await linesOf(o))[0].id };
    };

    it("6 at 10.00 with 1 free, today's price 9.00 typed: 48.71", async () => {
      const { o, id } = await six({ pricePerUnit: 9 });
      expect((await askThenSave(o, { items: [{ id, qty: 6, unitPrice: 9 }] })).total).toBe(48.71);
    });
    it("6 at 10.00 with 1 free, today's price 9.00, typed 8.00: 51.96", async () => {
      const { o, id } = await six({ pricePerUnit: 9 });
      expect((await askThenSave(o, { items: [{ id, qty: 6, unitPrice: 8 }] })).total).toBe(51.96);
    });
    it("6 with 1 free raised to 12, deal live: 108.25", async () => {
      state.promos = BUY5GET1;
      const { o, id } = await six();
      expect((await askThenSave(o, { items: [{ id, qty: 12 }] })).total).toBe(108.25);
    });
    it("deal changed since the order, price typed: the saved figure", async () => {
      state.promos = deal("BUY_N_GET_M", 1, 2);
      const { o, id } = await six();
      await askThenSave(o, { items: [{ id, qty: 6, unitPrice: 9.5 }] });
    });
    it("a line stored at 90.00, a 10.00 line added: 108.25", async () => {
      const [a, b] = [await product(), await product()];
      const o = await sell([{ productId: a, qty: 9, unitPrice: 10 }]);
      expect((await askThenSave(o, { items: [{ productId: b, qty: 1 }] })).total).toBe(108.25);
    });
    it("W-3928: nothing changed but today's rate 9 for a stored 8, goods 100.00: still 108.00", async () => {
      state.taxRate = "9";
      const o = await sell([{ productId: await product(), qty: 10, unitPrice: 10 }], {
        tax: 8,
        total: 108,
      });
      const id = (await linesOf(o))[0].id;
      expect((await askThenSave(o, { items: [{ id, qty: 10 }] })).total).toBe(108);
    });
    it("boxes and pieces, one line removed, one product on two lines", async () => {
      const [a, b] = [await product({ unitsPerBox: BOX, pricePerUnit: 12 }), await product()];
      const o = await sell([
        { productId: a, ...boxes(2, 12) },
        { productId: b, qty: 3, unitPrice: 10 },
        { productId: a, ...boxes(1, 11) },
      ]);
      const [x, y, z] = await linesOf(o);
      const got = await askThenSave(o, {
        items: [
          { id: x.id, qty: 30, boxes: 2, pieces: 6 },
          { id: y.id, action: "DELETE" },
          { id: z.id, qty: 36, boxes: 3, pieces: 0 },
        ],
      });
      // 2.5 x 12.00 + 3 x 11.00
      expect(got.subtotal).toBe(63);
      expect(got.lines.map((l) => l.id)).toEqual([x.id, z.id]);
    });
    const cents = async (status: string, invoice: Row) => {
      const cat = await w.prisma.trackedCategory.create({
        data: { ...T, name: `Excise ${++seq}`, taxType: "EXCISE_PER_UNIT", rate: 0.05 } as any,
      });
      const [a, b] = [await product({ trackedCategoryId: cat.id }), await product()];
      const o = await sell(
        [
          { productId: a, qty: 3, unitPrice: 10.1, trackedCategoryId: cat.id },
          { productId: b, qty: 3, unitPrice: 10.1 },
        ],
        { status, discountAmount: 10, shippingFee: 5 },
      );
      if (status === "DELIVERED")
        await w.prisma.orderItem.updateMany({
          where: { orderId: o },
          data: { deliveredQty: 3, status: "DELIVERED" },
        });
      const [x, y] = await linesOf(o);
      // each bill rounds its own 25.30 up to 2.09; the order rounds 50.60 down to 4.17
      const one = await bill(o, [x.id], {
        discount: 5,
        taxAmount: 2.24,
        shippingFee: 5,
        total: 32.54,
        ...invoice,
      });
      await bill(o, [y.id], { discount: 5, taxAmount: 2.09, total: 27.39, ...invoice });
      return { o, x, y, one };
    };
    it.each([
      ["draft", "PENDING", { status: "DRAFT" }],
      ["sent", "DELIVERED", { status: "SENT", sentAt: new Date() }],
    ])(
      "order discount 10.00, category tax, fee 5.00, two %s invoices with a cent to settle",
      async (_name, status, invoice) => {
        const { o, x, y } = await cents(status, invoice);
        const got = await askThenSave(o, {
          items: [
            { id: x.id, qty: 3, unitPrice: 10.13 },
            { id: y.id, qty: 3, unitPrice: 10.13 },
          ],
          ackSentRevert: true,
        });
        // the order rounds 50.78 at 8.25 % to 4.19; its two bills charge 2.09 each, and the order follows them
        expect(got).toMatchObject({
          subtotal: 60.78,
          discount: 10,
          shippingFee: 5,
          categoryTax: 0.15,
          tax: 4.18,
          total: 60.11,
        });
      },
    );
    it("a part-paid invoice", async () => {
      const { o, x, one } = await cents("DELIVERED", { status: "SENT", sentAt: new Date() });
      await pay(one.id);
      await askThenSave(o, { items: [{ id: x.id, unitPrice: 12 }] });
    });
    it("a sent invoice, not confirmed yet: the figure the confirmed save stores", async () => {
      const o = await sell([{ productId: await product(), qty: 2, unitPrice: 10 }]);
      const [x] = await linesOf(o);
      await bill(o, [x.id], { status: "SENT", sentAt: new Date() });
      const body = { items: [{ id: x.id, qty: 3 }] };
      const said = await save(o, body).catch((e) => e);
      expect(said.getResponse().code).toBe("ORDER_EDIT_REVERTS_SENT_INVOICE");
      const got = await quietAsk(o, body);
      await save(o, { ...body, ackSentRevert: true });
      expect(noIds(got)).toEqual(await stored(o));
      expect(got.total).toBe(32.48);
    });
    it("a cut under what was paid: a figure, where the save refuses", async () => {
      state.taxRate = null;
      const { o, x, one } = await cents("DELIVERED", { status: "SENT", sentAt: new Date() });
      await pay(one.id, 32);
      const body = { items: [{ id: x.id, unitPrice: 5 }] };
      const said = await save(o, body).catch((e) => e);
      expect(said.getResponse().code).toBe("ORDER_EDIT_WOULD_OVERPAY");
      const got = await quietAsk(o, body);
      expect(got.subtotal).toBe(45.3); // 3 x 5.00 + 3 x 10.10
      expect(got.total).toBe(40.45); // - 10.00 + 5.00 + 0.15
    });
    it("no items: only a return, the fee or a credit memo changed", async () => {
      const o = await sell([{ productId: await product(), qty: 2, unitPrice: 10 }]);
      expect((await askThenSave(o, { items: [], shippingFee: 7 })).total).toBe(28.65);
      const body = { items: [], replaceAll: false, appliedCreditNotes: [] };
      expect((await askThenSave(o, body)).total).toBe(28.65);
      const inlineReturn = { items: [] };
      expect((await quietAsk(o, { items: [], inlineReturn })).total).toBe(28.65);
    });
    it("a removed line, an unlisted line, an added product: in the save's own order", async () => {
      const [a, b] = [await product(), await product()];
      const o = await sell([
        { productId: a, qty: 1, unitPrice: 10 },
        { productId: b, qty: 1, unitPrice: 10 },
      ]);
      const [x, y] = await linesOf(o);
      const got = await askThenSave(o, {
        items: [
          { id: y.id, action: "DELETE" },
          { name: "Acme pallet fee", qty: 1, unitPrice: 3 },
          { productId: b, qty: 2 },
        ],
      });
      expect(got.lines[0].id).toBe(x.id);
      expect(got.lines.map((l) => [l.productId, l.qty])).toEqual([
        [a, 1],
        [null, 1],
        [b, 2],
      ]);
    });
    it("a price by a person who may not type one: the save's own 403", async () => {
      const o = await sell([{ productId: await product(), qty: 2, unitPrice: 10 }]);
      const [x] = await linesOf(o);
      const body = { items: [{ id: x.id, unitPrice: 4, overrideReason: "agreed" }] };
      const clerk = { ...w.jwt, role: "OPERATOR", sub: "00000000-0000-4000-8000-000000000001" };
      const asked = await ask(o, body, clerk).catch((e) => e);
      const saved = await save(o, body, clerk).catch((e) => e);
      expect(asked.getStatus()).toBe(403);
      expect(asked.getResponse().code).toBe("PRICE_EDIT_NOT_PERMITTED");
      expect(asked.getResponse()).toEqual(saved.getResponse());
    });
    it("this order changed: the save's own 409", async () => {
      const o = await sell([{ productId: await product(), qty: 2, unitPrice: 10 }]);
      const [x] = await linesOf(o);
      const body = { items: [{ id: x.id, qty: 3 }], expectedRevisionNumber: 99 };
      const asked = await ask(o, body).catch((e) => e);
      const saved = await save(o, body).catch((e) => e);
      expect(asked.getStatus()).toBe(409);
      expect(asked.getResponse()).toEqual(saved.getResponse());
    });
    it("a line raised past a quantity break", async () => {
      state.promos = BREAK12;
      const o = await sell([{ productId: await product(), qty: 6, unitPrice: 10 }]);
      const [{ id }] = await linesOf(o);
      await askThenSave(o, { items: [{ id, qty: 12 }] });
    });
    it("a price adjusted by hand and not sent again: the price the save keeps, also under a deal", async () => {
      state.promos = BREAK12;
      const [a, b] = [await product(), await product()];
      const by = { originalPrice: 10, priceType: "MANUAL", overrideReason: "agreed" };
      const o = await sell([
        { productId: a, qty: 6, unitPrice: 8, ...by },
        { productId: b, qty: 1, unitPrice: 10 },
      ]);
      const [x, y] = await linesOf(o);
      const beside = await askThenSave(o, { items: [{ id: y.id, qty: 2 }] });
      expect(beside.lines[0]).toMatchObject({ unitPrice: 8, subtotal: 48 });
      const raised = await askThenSave(o, { items: [{ id: x.id, qty: 12 }] });
      expect(raised.lines[0]).toMatchObject({ unitPrice: 8, subtotal: 96 });
    });
    it("a tax-exempt customer: no sales tax, no category tax", async () => {
      await w.prisma.customer.update({ where: { id: w.customerId }, data: { isTaxExempt: true } });
      const { o, x } = await cents("PENDING", { status: "DRAFT" });
      const got = await askThenSave(o, { items: [{ id: x.id, qty: 4 }] });
      // 4 x 10.10 + 3 x 10.10 - 10.00 + 5.00
      expect(got).toMatchObject({ subtotal: 70.7, tax: 0, categoryTax: 0, total: 65.7 });
    });
    it("a draft order", async () => {
      const o = await sell([{ productId: await product(), qty: 2, unitPrice: 10 }], {
        status: "DRAFT",
      });
      const [x] = await linesOf(o);
      await askThenSave(o, { items: [{ id: x.id, qty: 5 }] });
    });
  });

  describe("the customer", () => {
    /** The portal sends its whole list. `qty` by line index; `add` = products it adds. */
    const list = async (o: string, qty: Record<number, number>, add: Row[] = []) => ({
      items: [
        ...(await linesOf(o)).map((l, i) => ({
          orderItemId: l.id,
          productId: l.productId!,
          qty: qty[i] ?? Number(l.qty),
        })),
        ...add,
      ],
      namesLines: true,
    });
    const of = (got: Row, p: string) =>
      sumSignedMoney(got.lines.filter((l: Row) => l.productId === p).map((l: Row) => l.subtotal));

    it("added product, list 60.00, last paid 70.00, buy 2 get 1, 3 pieces: 210.00", async () => {
      const [a, b] = [await product(), await product({ pricePerUnit: 60 })];
      await sell(
        [{ productId: b, qty: 1, unitPrice: 70, originalPrice: 60, priceType: "MANUAL" }],
        { status: "DELIVERED" },
      );
      const o = await sell([{ productId: a, qty: 1, unitPrice: 10 }]);
      state.promos = BUY2GET1;
      const got = await askThenSave(o, await list(o, {}, [{ productId: b, qty: 3 }]), buyer);
      expect(of(got, b)).toBe(210);
    });
    it("added variant without its own category, deal on the family's: 180.00", async () => {
      const [a, family] = [await product(), await product({ category: "Drinks" })];
      const b = await product({ pricePerUnit: 60, parentProductId: family, category: null });
      const o = await sell([{ productId: a, qty: 1, unitPrice: 10 }]);
      state.promos = deal("BUY_N_GET_M", 1, 2, { scope: "CATEGORY", category: "Drinks" });
      const got = await askThenSave(o, await list(o, {}, [{ productId: b, qty: 3 }]), buyer);
      expect(of(got, b)).toBe(180);
    });
    it("3 at 55.00 with 1 free, deal ended, raised to 6: 275.00", async () => {
      const p = await product({ pricePerUnit: 60 });
      const o = await sell([
        {
          productId: p,
          qty: 3,
          unitPrice: 55,
          promoFreeUnits: 1,
          priceType: "DISCOUNTED",
          originalPrice: 60,
        },
      ]);
      expect((await askThenSave(o, await list(o, { 0: 6 }), buyer)).total).toBe(275);
    });
    it.each([
      ["B to 4", { 1: 4 * BOX }, 300],
      ["B to 6", { 1: 6 * BOX }, 360],
      ["A to 4", { 0: 4 * BOX }, 300],
      ["B to 2", { 1: 2 * BOX }, 240],
    ])("two lines of one product, 3 boxes each, 2 free on A, %s: %#", async (_name, qty, total) => {
      state.promos = BUY2GET1;
      const p = await product({ unitsPerBox: BOX, pricePerUnit: 60 });
      const o = await sell([
        { productId: p, ...boxes(3, 60, { promoFreeUnits: 2, priceType: "PROMO" }) },
        { productId: p, ...boxes(3, 60) },
      ]);
      expect((await askThenSave(o, await list(o, qty), buyer)).total).toBe(total);
    });
    it.each([
      ["3 to 4 boxes", 4, 150],
      ["3 to 6 boxes", 6, 200],
    ])("agreed 50.00, product repacked, deal running, %s", async (_name, to, total) => {
      state.promos = BUY2GET1;
      const p = await product({ unitsPerBox: BOX * 2, pricePerUnit: 60 });
      const o = await sell([
        {
          productId: p,
          ...boxes(3, 50, { promoFreeUnits: 1, priceType: "DISCOUNTED", originalPrice: 60 }),
        },
      ]);
      expect((await askThenSave(o, await list(o, { 0: to * BOX }), buyer)).total).toBe(total);
    });
    it("a line raised past a quantity break: 12 at 9.00", async () => {
      state.promos = BREAK12;
      const o = await sell([{ productId: await product(), qty: 6, unitPrice: 10 }]);
      const got = await askThenSave(o, await list(o, { 0: 12 }), buyer);
      expect(got.lines[0]).toMatchObject({ unitPrice: 9, subtotal: 108 });
    });
    it("a price adjusted by hand, another line raised, a deal running: the price the save keeps", async () => {
      state.promos = BREAK12;
      const [a, b] = [await product(), await product()];
      const by = { originalPrice: 10, priceType: "MANUAL", overrideReason: "agreed" };
      const o = await sell([
        { productId: a, qty: 12, unitPrice: 8, ...by },
        { productId: b, qty: 1, unitPrice: 10 },
      ]);
      const got = await askThenSave(o, await list(o, { 1: 2 }), buyer);
      expect(got.lines[0]).toMatchObject({ unitPrice: 8, subtotal: 96 });
    });
    it("another customer's order: the save's own refusal, nothing written", async () => {
      const o = await sell([{ productId: await product(), qty: 1, unitPrice: 10 }]);
      const body = await list(o, { 0: 2 });
      const before = await everything();
      const asked = await ask(o, body, stranger).catch((e) => e);
      const saved = await save(o, body, stranger).catch((e) => e);
      expect(asked.getStatus()).toBe(403);
      expect(asked.getResponse()).toEqual(saved.getResponse());
      expect(await everything()).toEqual(before);
    });
    it.each([false, true])(
      "more than 100,000 of a line: the save's own refusal (added: %s)",
      async (added) => {
        const p = await product();
        const o = await sell([{ productId: p, qty: 1, unitPrice: 10 }]);
        const more = added ? [{ productId: await product(), qty: 100_001 }] : [];
        const body = await list(o, added ? {} : { 0: 100_001 }, more);
        const asked = await ask(o, body, buyer).catch((e) => e);
        const saved = await save(o, body, buyer).catch((e) => e);
        expect(asked.getStatus()).toBe(400);
        expect(asked.getResponse()).toEqual(saved.getResponse());
      },
    );
    it("ackSentRevert is taken from the portal too, and means nothing there", async () => {
      const o = await sell([{ productId: await product(), qty: 1, unitPrice: 10 }]);
      const body = await list(o, { 0: 2 });
      expect((await quietAsk(o, { ...body, ackSentRevert: true }, buyer)).total).toBe(20);
    });
    it("a field the portal never sends is refused as the save refuses it", async () => {
      const o = await sell([{ productId: await product(), qty: 1, unitPrice: 10 }]);
      const e = await ask(o, { ...(await list(o, {})), shippingFee: 1 }, buyer).catch((x) => x);
      expect(e.getResponse().code).toBe("BUYER_EDIT_INPUT_NOT_ALLOWED");
    });
  });

  it("another tenant's order: not found, nothing written", async () => {
    const o = await sell([{ productId: await product(), qty: 1, unitPrice: 10 }]);
    const before = await everything();
    const e = await w.orders.tenantCtx
      .run("00000000-0000-4000-8000-000000000000", () =>
        askEditTotal(w.orders, o, { items: [] } as any, {
          ...w.jwt,
          tenantId: "00000000-0000-4000-8000-000000000000",
        }),
      )
      .catch((x: any) => x);
    expect(e.getStatus()).toBe(404);
    expect(await everything()).toEqual(before);
  });

  // the amounts the order page's own tests worked out (page.unit-line-loose-pieces, page.r3-detail-edit)
  describe("3 Cases + 8 pcs at 24.00, 88.00", () => {
    const PART = { qty: 44, boxes: 3, pieces: 8, unitsPerBox: 12, unitLabel: "Case" };
    const EIGHT = { qty: 8, boxes: 0, subtotal: 16 };
    const cases = (n: number, over: Row = {}) => ({ qty: n, unitLabel: "Case", ...over });
    const DELIVERED = { status: "DELIVERED", deliveredQty: 44 };
    it.each<[string, Row, Row, number, string?, number?]>([
      ["price 30.00", {}, cases(3, { unitPrice: 30 }), 110],
      ["price 20.00", {}, cases(3, { unitPrice: 20 }), 73.33],
      ["4 Cases", {}, cases(4), 96],
      ["2 Cases", {}, cases(2), 48],
      ["4 Cases at 30.00", {}, cases(4, { unitPrice: 30 }), 120],
      ["1 Pack", {}, { qty: 1, unitLabel: "Pack" }, 12],
      ["3 Packs", {}, { qty: 3, unitLabel: "Pack" }, 36],
      ["1 Case", {}, cases(1), 24],
      ["price 30.00, sales tax", {}, cases(3, { unitPrice: 30 }), 121, "10"],
      ["price 30.00, a tax per piece", {}, cases(3, { unitPrice: 30 }), 114.4, undefined, 0.1],
      ["a free Case, a note", { promoFreeUnits: 1, subtotal: 64 }, { notes: "top shelf" }, 64],
      ["price 30.00, delivered", DELIVERED, { unitLabel: "Case", unitPrice: 30 }, 110],
      [
        "0 Cases + 8 pcs, price 30.00",
        EIGHT,
        { unitLabel: "Case", unitPrice: 30, boxes: 0, pieces: 8 },
        20,
      ],
      [
        "0 Cases + 8 pcs, price 30.00, delivered",
        { ...EIGHT, ...DELIVERED, deliveredQty: 8 },
        { unitLabel: "Case", unitPrice: 30, boxes: 0, pieces: 8 },
        20,
      ],
      ["0 Cases + 8 pcs, a note", EIGHT, { notes: "top shelf" }, 16],
      ["a split that isn't its quantity, a note", { qty: 40, subtotal: 80 }, { notes: "x" }, 80],
      // sent with its count, the save itself makes it 3 whole Cases
      ["a split that isn't its quantity, 3 Cases", { qty: 40, subtotal: 80 }, cases(3), 72],
    ])("%s", async (_name, line, entry, total, taxRate = "0", perPiece = 0) => {
      state.taxRate = taxRate;
      const cat =
        perPiece &&
        (await w.prisma.trackedCategory.create({
          data: { ...T, name: `Fee ${++seq}`, taxType: "EXCISE_PER_UNIT", rate: perPiece } as any,
        }));
      const trackedCategoryId = cat ? cat.id : null;
      const p = await product({ pricePerUnit: 2, trackedCategoryId });
      await w.prisma.productUnit.createMany({
        data: [
          { ...T, productId: p, label: "Case", factorToBase: 12, price: 24 },
          { ...T, productId: p, label: "Pack", factorToBase: 6, price: 12 },
        ],
      });
      const o = await sell(
        [{ productId: p, unitPrice: 24, subtotal: 88, ...PART, trackedCategoryId, ...line }],
        line.status ? { status: line.status } : {},
      );
      const [{ id }] = await linesOf(o);
      expect((await askThenSave(o, { items: [{ id, ...entry }] })).total).toBe(total);
    });
    it("price 30.00, a fee of 5.00: 115.00; then another product at 5.00, 36 of it: 180.00 and the fee", async () => {
      const [p, tray] = [await product({ pricePerUnit: 2 }), await product({ pricePerUnit: 5 })];
      await w.prisma.productUnit.create({
        data: { ...T, productId: p, label: "Case", factorToBase: 12, price: 24 },
      });
      const o = await sell([{ productId: p, unitPrice: 24, subtotal: 88, ...PART }], {
        shippingFee: 5,
        total: 93,
      });
      const [{ id }] = await linesOf(o);
      const priced = await askThenSave(o, { items: [{ id, ...cases(3, { unitPrice: 30 }) }] });
      expect(priced.total).toBe(115);
      const swap = { id, substituteProductId: tray, qty: 36 };
      // without the unit's name the save refuses a swap on a Case line, and so does the ask
      const asked = await ask(o, { items: [swap] }).catch((e) => e);
      const refused = await save(o, { items: [swap] }).catch((e) => e);
      expect(asked.getResponse().code).toBe("UNIT_AWARE_LINE");
      expect(asked.getResponse()).toEqual(refused.getResponse());
      const swapped = await askThenSave(o, { items: [{ ...swap, unitLabel: null }] });
      expect(swapped).toMatchObject({ subtotal: 180, total: 185 });
    });
    it("10 at 2.00 raised to 15: 30.00", async () => {
      const p = await product({ pricePerUnit: 2 });
      const o = await sell([{ productId: p, qty: 10, unitPrice: 2 }]);
      const [{ id }] = await linesOf(o);
      expect((await askThenSave(o, { items: [{ id, qty: 15 }] })).total).toBe(30);
    });
  });

  describe("each entry the order page sends", () => {
    const key = () => ({ ...T, featureKey: INVOICE_EDIT_MOVES_STOCK_KEY });
    afterEach(async () => {
      w.orders.featureConfig = undefined;
      await w.prisma.tenantFeatureConfig.deleteMany({ where: key() });
    });
    /** The order as the page has it open; the server itself must read the line's `mode` as the page's test has it. */
    const opened = async (
      lines: Row[],
      order: Row,
      { mode = "EDIT", led, operator }: { mode?: string; led?: boolean; operator?: boolean },
    ) => {
      const user = { ...w.jwt, role: operator ? "OPERATOR" : "TENANT_ADMIN" };
      if (led)
        await w.prisma.tenantFeatureConfig.create({
          data: { ...key(), mode: "on", reason: "test" },
        });
      w.orders.featureConfig = { getEffectiveMode: async () => (led ? "on" : "off") };
      const o = await sell(lines, order);
      // the goods left the shelf, as the sale books them
      for (const { productId, deliveredQty } of lines)
        if (productId && deliveredQty)
          await w.prisma.stockMovement.create({
            data: {
              ...{ ...T, productId, type: "SALE", quantity: -deliveredQty },
              ...{ reference: orderStockReference(o), notes: "CREATE" },
            } as any,
          });
      const read: any = await w.prisma.order.findUniqueOrThrow({
        where: { id: o },
        include: { lineItems: true },
      });
      await w.inTenant(() => attachLineEditModes(w.orders, read, user));
      expect(read.lineItems.map((l: Row) => l.lineEditMode)).toEqual(lines.map(() => mode));
      return { o, id: (await linesOf(o))[0].id, user };
    };
    const levels = (productId: string, ladder: Record<string, [number, number]>) =>
      w.prisma.productUnit.createMany({
        data: Object.entries(ladder).map(([label, [factorToBase, price]]) => ({
          ...{ ...T, productId, label, factorToBase, price },
        })),
      });

    it.each(
      PRICE_ALONE.rows.flatMap((r) => r.on.map((status: string) => [r.name, status, r] as const)),
    )(
      "only a price typed, %s (%s): the new price is answered and stored",
      async (_n, status, r) => {
        const own = PRICE_ALONE.lines[r.line];
        const productId = "productId" in own ? null : await product({ pricePerUnit: 2 });
        if (own.unitLabel) await levels(productId!, { Case: [12, 24] });
        const done = r.mode ? { status: "DELIVERED", deliveredQty: own.qty } : {};
        const { o, id, user } = await opened([{ ...own, productId, ...done }], { status }, r);
        const label = own.unitLabel ? { productId } : {};
        const action = productId ? { action: "UPDATE" } : {};
        const entry = { id, ...action, ...label, ...r.sends, unitPrice: r.price };
        const answer = await askThenSave(o, { items: [entry] }, user);
        const line = { qty: own.qty, unitPrice: r.price, subtotal: r.total };
        expect(answer).toMatchObject({ total: r.total, lines: [line] });
      },
    );

    /** Puts the order on a stop of a finished route. */
    const onRoute = async (o: string) => {
      const { route, routeStop, routeRun, routeRunStop, order } = w.prisma as any;
      const at = { ...T, stopNumber: 1, customerId: w.customerId };
      const { id: routeId } = await route.create({ data: { ...T, name: `${w.slug} ${++seq}` } });
      const { id: routeStopId } = await routeStop.create({ data: { ...at, routeId } });
      const run = { ...T, routeId, scheduledDate: new Date(), status: "COMPLETED" };
      const { id: routeRunId } = await routeRun.create({ data: run });
      const stop = await routeRunStop.create({ data: { ...at, routeRunId, routeStopId } });
      await order.update({ where: { id: o }, data: { routeRunId, routeRunStopId: stop.id } });
    };
    const dollars = (shown: string) => Number(shown.slice(1));

    it.each(PAGE.rows.filter((r) => r.sends).map((r) => [r.name, r] as const))(
      "%s: answered, stored, and the table's amount",
      async (_name, r) => {
        state.taxRate = r.taxRate ?? null;
        const { lineEditMode: mode, routeRunStopId, status, ...over } = r.over ?? {};
        const own = { ...PAGE.lines[r.line], ...over };
        const { categoryTaxType, categoryTaxRate, categoryPriceIncludesTax: _p, ...line } = own;
        const category =
          own.categoryTaxAmount &&
          (await w.prisma.trackedCategory.create({
            data: {
              ...{ ...T, name: `Fee ${++seq}`, taxType: categoryTaxType ?? "EXCISE_PER_UNIT" },
              rate: categoryTaxRate ?? own.categoryTaxAmount / own.qty,
            } as any,
          }));
        const trackedCategoryId = category ? category.id : null;
        const listed = line.productId !== null;
        const p1 = listed ? await product({ pricePerUnit: 2, trackedCategoryId }) : null;
        if (p1) await levels(p1, { Case: [12, 24], Pack: [6, 12], Crate: [24, 12] });
        const row = { ...line, productId: p1, trackedCategoryId };
        if (own.deliveredQty) row.status = "DELIVERED";
        const { o, id, user } = await opened(
          r.twice ? [row, row] : [row],
          { status: status ?? "PENDING", total: own.subtotal * (r.twice ? 2 : 1), ...r.order },
          { mode, led: mode === "CORRECT" },
        );
        if (routeRunStopId) await onRoute(o);
        const real: Row = { "p-1": p1 };
        const other = r.sends.substituteProductId;
        if (other) {
          const { name: _name, ...fields } = PAGE.products![other]; // a name is unique in the tenant
          real[other] = await product(fields);
        }
        const body = (sends: Row) => {
          const { productId, substituteProductId: swap } = sends;
          return {
            items: [
              {
                ...{ id, ...(listed && !swap ? { action: "UPDATE" } : {}), ...sends },
                ...(productId ? { productId: real[productId] } : {}),
                ...(swap ? { substituteProductId: real[swap] } : {}),
              },
            ],
          };
        };
        // the unit the page leaves out: refused on both, so its question would end in a dash
        if (r.refuses)
          for (const send of [ask, save])
            await expect(send(o, body(r.refuses.sends), user)).rejects.toThrow(r.refuses.says);
        if (r.counted) {
          const { lines } = await quietAsk(o, body(r.counted.sends), user);
          expect(lines[0].subtotal).toBe(dollars(r.counted.shows));
        }
        const answer = await askThenSave(o, body(r.sends), user);
        expect(answer.lines[0].subtotal).toBe(dollars(r.shows));
        if (r.total) expect(answer.total).toBe(dollars(r.total));
        const [after] = await linesOf(o);
        const { subtotal: _s, unitLabel = after.unitLabel, ...stores } = r.stores ?? {};
        expect(after.unitLabel).toBe(unitLabel);
        expect(after.notes ?? undefined).toBe(r.sends.notes);
        for (const [field, value] of Object.entries(stores))
          expect([field, Number((after as Row)[field])]).toEqual([field, value]);
      },
    );
  });

  it("a driver: refused as the save refuses off the run, answered on it, also when nothing is left to do", async () => {
    const [a, b] = [await product(), await product()];
    const o = await sell([
      { productId: a, qty: 1, unitPrice: 10 },
      { productId: b, qty: 1, unitPrice: 10, status: "CANCELLED", subtotal: 0 },
    ]);
    const driver = { ...w.jwt, role: "DRIVER" };
    const [x] = await linesOf(o);
    const body = { items: [{ id: x.id, qty: 2 }] };
    const asked = await ask(o, body, driver).catch((e) => e);
    const saved = await save(o, body, driver).catch((e) => e);
    expect(asked.getStatus()).toBe(403);
    expect(asked.getResponse()).toEqual(saved.getResponse());

    const { id: driverId } = await w.prisma.driver.create({
      data: { ...T, userId: w.jwt.sub } as any,
    });
    const route = await w.prisma.route.create({ data: { ...T, name: w.slug } as any });
    const routeStop = await w.prisma.routeStop.create({
      data: { ...T, routeId: route.id, stopNumber: 1, customerId: w.customerId } as any,
    });
    const run = await w.prisma.routeRun.create({
      data: {
        ...T,
        routeId: route.id,
        scheduledDate: new Date(),
        status: "IN_PROGRESS",
        driverId,
      } as any,
    });
    const stop = await w.prisma.routeRunStop.create({
      data: {
        ...T,
        routeRunId: run.id,
        routeStopId: routeStop.id,
        customerId: w.customerId,
        stopNumber: 1,
      } as any,
    });
    await w.prisma.order.update({
      where: { id: o },
      data: { routeRunId: run.id, routeRunStopId: stop.id },
    });
    expect((await askThenSave(o, body, driver)).total).toBe(20);
    // striking off a cancelled line ends before the edit's transaction: the order as it stands
    const gone = await w.prisma.orderItem.findFirstOrThrow({
      where: { orderId: o, productId: b },
    });
    const same = await askThenSave(o, { items: [{ id: gone.id, action: "CANCEL" }] }, driver);
    expect(same).toMatchObject({ total: 20, lines: [{ productId: a, qty: 2 }] });
  });

  it("over the credit limit and out of stock: a figure, where the save refuses", async () => {
    await w.prisma.customer.update({ where: { id: w.customerId }, data: { creditLimit: 1 } });
    w.orders.oversellReader = { read: async () => ({ allowOversell: false }) };
    const p = await product({}, 5);
    const o = await sell([{ productId: p, qty: 1, unitPrice: 10 }]);
    const [x] = await linesOf(o);
    const body = { items: [{ id: x.id, qty: 500 }] };
    expect((await quietAsk(o, body)).total).toBe(5000);
    await expect(save(o, body)).rejects.toBeDefined();
  });

  it.each(["licence", "selling restriction"])(
    "a %s that refuses the save: a figure all the same, and the one stored once it is lifted",
    async (which) => {
      const { authGuard, sellingRestrictions } = w.orders;
      const refuse = jest.fn().mockRejectedValue(new ForbiddenException("NOT_FOR_SALE"));
      const o = await sell([{ productId: await product(), qty: 1, unitPrice: 10 }]);
      const body = { items: [{ productId: await product(), qty: 2 }] };
      let got: Row;
      try {
        if (which === "licence") w.orders.authGuard = { assertAuthorizedOrThrow: refuse };
        else
          w.orders.sellingRestrictions = {
            getPolicy: async () => ({ enabled: true, addressPrecedence: "BILLING_FIRST" }),
            assertLinesSellable: refuse,
          };
        got = await quietAsk(o, body);
        expect(refuse).not.toHaveBeenCalled();
        await expect(save(o, body)).rejects.toThrow("NOT_FOR_SALE");
      } finally {
        Object.assign(w.orders, { authGuard, sellingRestrictions });
      }
      expect(got.total).toBe(30);
      await save(o, body);
      expect(noIds(got)).toEqual(await stored(o));
    },
  );

  describe("over HTTP, the two real routes", () => {
    let app: INestApplication;
    beforeAll(async () => {
      const as = (fill: (req: any) => void) => ({
        canActivate: (c: any) => {
          fill(c.switchToHttp().getRequest());
          return true;
        },
      });
      const module = await Test.createTestingModule({
        controllers: [OrdersController, BuyerController],
        providers: [
          { provide: OrdersService, useValue: w.orders },
          { provide: PrismaService, useValue: w.prisma },
          { provide: TenantContextService, useValue: w.orders.tenantCtx },
        ],
      })
        .useMocker(
          () =>
            new Proxy(
              {},
              { get: (_t, p) => (p === "then" || typeof p === "symbol" ? undefined : jest.fn()) },
            ),
        )
        .overrideGuard(JwtAuthGuard)
        .useValue(as((req) => (req.user = { ...w.jwt, role: "TENANT_ADMIN" })))
        .overrideGuard(BuyerJwtAuthGuard)
        .useValue(as(() => undefined))
        .overrideGuard(BuyerSellerContextGuard)
        .useValue(
          as(
            (req) =>
              (req.buyerCustomer = {
                ...T,
                tenantSlug: w.slug,
                customerId: w.customerId,
                userId: w.jwt.sub,
              }),
          ),
        )
        .compile();
      app = module.createNestApplication({ logger: false });
      app.useGlobalPipes(buildGlobalValidationPipe());
      app.use((_req: any, _res: any, next: any) => void w.orders.tenantCtx.run(w.tenantId, next));
      await listenOnLoopback(app);
    });
    afterAll(() => app?.close());

    it.each([
      ["the office", "/orders", (l: Row) => ({ id: l.id })],
      [
        "the customer",
        "/buyer/orders",
        (l: Row) => ({ orderItemId: l.id, productId: l.productId }),
      ],
    ])("%s: the answer, then the save; a count of 0 is a 400 on both", async (_n, path, names) => {
      const http = request(app.getHttpServer());
      const o = await sell([{ productId: await product(), qty: 1, unitPrice: 10 }]);
      const [l] = await linesOf(o);
      const url = `${path}/${o}/items`;
      const body = (qty: number) => ({ items: [{ ...names(l), qty }] });
      const before = await everything();
      const zero = await http.post(`${url}/total`).send(body(0));
      expect(zero.status).toBe(400);
      const got = await http.post(`${url}/total`).send(body(3));
      expect(got.status).toBe(200);
      expect(await everything()).toEqual(before);
      expect((await http.patch(url).send(body(0))).body).toEqual(zero.body);
      expect((await http.patch(url).send(body(3))).status).toBe(200);
      expect(noIds(got.body)).toEqual(await stored(o));
      expect(got.body.total).toBe(30);
    });
    /** 4 at 10.00 and 2 at 5.00, all of it billed: 50.00. */
    const billed = async (status: string, paid: number) => {
      const [a, b] = [await product(), await product({ pricePerUnit: 5 })];
      const o = await sell(
        [
          { productId: a, qty: 4, unitPrice: 10 },
          { productId: b, qty: 2, unitPrice: 5 },
        ],
        { status },
      );
      const lines = await linesOf(o);
      for (const [i, l] of lines.entries()) {
        const part = status === "PARTIALLY_DELIVERED";
        if (status === "DELIVERED" || (part && i === 0))
          await w.prisma.orderItem.update({
            where: { id: l.id },
            data: { deliveredQty: part ? 2 : l.qty, status: part ? "PARTIAL" : "DELIVERED" },
          });
      }
      const inv = await bill(
        o,
        lines.map((l) => l.id),
        { status: "SENT", sentAt: new Date() },
      );
      if (paid) await pay(inv.id, paid);
      if (paid === 50)
        await w.prisma.invoice.update({ where: { id: inv.id }, data: { status: "PAID" } });
      return { o, x: lines[0].id, y: lines[1].id };
    };
    it("a note alone on an order whose invoice has a payment: answered, not saved; the save stores it", async () => {
      const http = request(app.getHttpServer());
      const { o, x } = await billed("PENDING", 5);
      for (const body of [
        { items: [{ id: x, notes: "ring first" }] },
        { items: [], orderNotes: "x" },
      ]) {
        const before = await everything();
        const asked = await http.post(`/orders/${o}/items/total`).send(body);
        expect(asked.status).toBe(200);
        expect(await everything()).toEqual(before);
        expect((await http.patch(`/orders/${o}/items`).send(body)).status).toBe(200);
        expect(noIds(asked.body)).toEqual(await stored(o));
        expect(asked.body.total).toBe(50);
      }
      expect((await linesOf(o))[0].notes).toBe("ring first");
    });
    it("every edit the save takes on a sent, part-paid, paid or delivered order is answered with its figures", async () => {
      const http = request(app.getHttpServer());
      const extra = await product();
      const edits: Record<string, (x: string, y: string) => Row> = {
        "count up": (x) => ({ items: [{ id: x, qty: 6 }] }),
        "count down": (x) => ({ items: [{ id: x, qty: 3 }] }),
        "price up": (x) => ({ items: [{ id: x, unitPrice: 12, overrideReason: "agreed" }] }),
        "price down": (x) => ({ items: [{ id: x, unitPrice: 8, overrideReason: "agreed" }] }),
        "same count": (x) => ({ items: [{ id: x, qty: 4 }] }),
        "line note": (x) => ({ items: [{ id: x, notes: "ring first" }] }),
        "order note": () => ({ items: [], orderNotes: "ring first" }),
        "note and price": (x) => ({ items: [{ id: x, notes: "n", unitPrice: 12 }] }),
        "add a line": () => ({ items: [{ productId: extra, qty: 1 }] }),
        "delete a line": (_x, y) => ({ items: [{ id: y, action: "DELETE" }] }),
        "cancel a line": (_x, y) => ({ items: [{ id: y, action: "CANCEL" }] }),
        "a fee": () => ({ items: [], shippingFee: 7 }),
      };
      const wrong: string[] = [];
      const seen: string[] = [];
      for (const status of ["PENDING", "OUT_FOR_DELIVERY", "PARTIALLY_DELIVERED", "DELIVERED"])
        for (const paid of [0, 5, 50])
          for (const [name, edit] of Object.entries(edits)) {
            const { o, x, y } = await billed(status, paid);
            const url = `/orders/${o}/items`;
            const body = edit(x, y);
            const asked = await http.post(`${url}/total`).send(body);
            const sure = { ...body, ackSentRevert: true };
            let saved = await http.patch(url).send(sure);
            const plan = saved.body.invoicePreview; // the page's "Update invoice and save"
            if (saved.status === 409 && plan)
              saved = await http.patch(url).send({
                ...sure,
                invoiceUpdate: {
                  invoiceId: plan.invoiceId,
                  choices: {},
                  expectedUpdatedAt: plan.updatedAt,
                  expectedNewTotal: plan.newInvoiceTotal,
                  expectedOrderTotal: plan.orderTotalAfter,
                },
              });
            const how = `${status}, paid ${paid}, ${name}${plan ? " (invoice updated)" : ""}`;
            const code = saved.body.code ?? saved.body.message;
            seen.push(
              `${how}: save ${saved.status} ${code ?? ""}, ask ${asked.status} ${asked.body.total}`,
            );
            const same =
              saved.status === 200
                ? asked.status === 200 &&
                  JSON.stringify(noIds(asked.body)) === JSON.stringify(await stored(o))
                : asked.status === 200 ||
                  (!!asked.body.code && asked.body.code === saved.body.code);
            if (!same)
              wrong.push(`${how}: save ${saved.status} ${code}, ask ${JSON.stringify(asked.body)}`);
          }
      process.stdout.write(`W-3683 table:\n${seen.join("\n")}\n`);
      expect(wrong).toEqual([]);
      expect(seen.filter((row) => row.includes(": save 200 ")).length).toBeGreaterThanOrEqual(100);
    }, 240_000);
    it("the customer: boxes and pieces that don't add up get the save's own 400", async () => {
      const http = request(app.getHttpServer());
      const p = await product({ unitsPerBox: BOX, pricePerUnit: 12 });
      const o = await sell([{ productId: p, ...boxes(1, 12) }]);
      const [l] = await linesOf(o);
      const items = [{ orderItemId: l.id, productId: p, qty: 30, boxes: 2, pieces: 0 }];
      const asked = await http.post(`/buyer/orders/${o}/items/total`).send({ items });
      expect(asked.status).toBe(400);
      const saved = await http.patch(`/buyer/orders/${o}/items`).send({ items });
      expect(asked.body).toEqual(saved.body);
    });

    describe("one line billed on two invoices at two prices", () => {
      type Kind = "DRAFT" | "SENT";
      /** 5 at 45.00 = 225.00, billed 2 at 37.50 and 3 at 50.00 through the services, beside a line of 10.00. */
      const twoPrices = async (status: string, kinds: Kind[]) => {
        const o = await sell([
          { productId: await product({ pricePerUnit: 45 }), qty: 5, unitPrice: 45 },
          { productId: await product(), qty: 1, unitPrice: 10 },
        ]);
        const [x, y] = await linesOf(o);
        // an invoice takes a price of its own only on a delivered order
        for (const l of [x, y])
          await w.prisma.orderItem.update({
            where: { id: l.id },
            data: { deliveredQty: l.qty, status: "DELIVERED" },
          });
        await w.prisma.order.update({ where: { id: o }, data: { status: "DELIVERED" } });
        const parts = [
          [{ orderItemId: x.id, qty: 2 }],
          [
            { orderItemId: x.id, qty: 3 },
            { orderItemId: y.id, qty: 1 },
          ],
        ];
        const ids: string[] = [];
        for (const items of parts) {
          const made: Row = await w.inTenant(() => invoices.createPartialFromOrder(o, { items }));
          ids.push(made.id);
        }
        for (const [n, price] of [37.5, 50].entries()) {
          const inv = await w.prisma.invoice.findUniqueOrThrow({
            where: { id: ids[n] },
            include: { items: true },
          });
          const items = inv.items.map((r: Row) => ({
            id: r.id,
            productId: r.productId,
            orderItemId: r.orderItemId,
            description: r.description,
            qty: Number(r.qty),
            unitPrice: r.orderItemId === x.id ? price : Number(r.unitPrice),
            taxRate: Number(r.taxRate),
          }));
          const expectedUpdatedAt = inv.updatedAt.toISOString();
          await w.inTenant(() => invoices.update(ids[n], { expectedUpdatedAt, items } as never));
          if (kinds[n] === "SENT")
            await w.inTenant(() => invoices.send(ids[n], { suppressNotify: true } as never));
        }
        if (status === "PENDING") {
          await w.prisma.orderItem.updateMany({
            where: { orderId: o },
            data: { deliveredQty: 0, status: "PENDING" },
          });
          await w.prisma.order.update({ where: { id: o }, data: { status: "PENDING" } });
        }
        return { o, x: x.id as string, y: y.id as string };
      };
      /** Every amount on the order and on both invoices, read back. */
      const amounts = async (o: string) => {
        const order = await w.prisma.order.findUniqueOrThrow({ where: { id: o } });
        const billed = await w.prisma.invoice.findMany({
          where: { orderId: o },
          orderBy: { total: "asc" },
          include: { items: { orderBy: { qty: "desc" } } },
        });
        const figures = (l: Row) => [Number(l.qty), Number(l.unitPrice), Number(l.subtotal)];
        return {
          order: Number(order.total),
          lines: (await linesOf(o)).map(figures),
          invoices: billed.map((i: Row) => [Number(i.total), ...i.items.map(figures)]),
        };
      };
      const switched = async (on: boolean, run: () => Promise<void>) => {
        const were = [w.orders.featureConfig, invoices.featureConfig];
        const keys = ["invoice_edit_moves_stock", "invoice_edit_before_delivery"];
        const featureConfig = {
          getEffectiveMode: async (_t: string, key: string) =>
            on && keys.includes(key) ? "on" : "unset",
        };
        Object.assign(w.orders, { featureConfig });
        Object.assign(invoices, { featureConfig });
        try {
          await run();
        } finally {
          [w.orders.featureConfig, invoices.featureConfig] = were;
        }
      };
      const both = (o: string, body: object) => {
        const http = request(app.getHttpServer());
        const sent = { ...body, ackSentRevert: true };
        return {
          ask: () => http.post(`/orders/${o}/items/total`).send(sent),
          save: () => http.patch(`/orders/${o}/items`).send(sent),
        };
      };
      type Sold = { x: string; y: string };
      const NOTES: Record<string, (f: Sold) => object> = {
        "its note": (f) => ({ items: [{ id: f.x, action: "UPDATE", notes: "Acme" }] }),
        "its note beside its own count": (f) => ({
          items: [{ id: f.x, action: "UPDATE", qty: 5, notes: "Acme" }],
        }),
        "the other line's note": (f) => ({ items: [{ id: f.y, action: "UPDATE", notes: "Acme" }] }),
        "the order's note": () => ({ items: [], orderNotes: "Acme" }),
      };
      const KINDS: Kind[][] = [
        ["DRAFT", "DRAFT"],
        ["SENT", "SENT"],
        ["SENT", "DRAFT"],
      ];
      const rows = [false, true].flatMap((on) =>
        ["PENDING", "DELIVERED"].flatMap((status) =>
          KINDS.flatMap((kinds) =>
            Object.keys(NOTES)
              // a count sent back on goods not delivered re-prices its line, as it always has: not a note alone
              .filter((note) => on || status === "DELIVERED" || !note.includes("count"))
              .map((note) => [note, status, kinds.join(" + "), on] as const),
          ),
        ),
      );
      it.each(rows)("%s, %s, %s, invoice-first %s: no amount moves", (note, status, kinds, on) =>
        switched(on, async () => {
          const f = await twoPrices(status, kinds.split(" + ") as Kind[]);
          const before = await amounts(f.o);
          expect(before.order).toBe(235);
          expect(before.invoices).toEqual([
            [75, [2, 37.5, 75]],
            [160, [3, 50, 150], [1, 10, 10]],
          ]);
          const { ask: asks, save: saves } = both(f.o, NOTES[note](f));
          const asked = await asks();
          expect([asked.status, asked.body.total]).toEqual([200, 235]);
          const saved = await saves();
          expect([saved.status, Number(saved.body.total)]).toEqual([200, 235]);
          expect(saved.body.invoiceOutOfStep).toBeUndefined();
          expect(await amounts(f.o)).toEqual(before);
          const [x, y] = await linesOf(f.o);
          const { notes } = await w.prisma.order.findUniqueOrThrow({ where: { id: f.o } });
          const written = { x: x.notes ?? "", y: y.notes ?? "", order: (notes ?? "").trim() };
          const at = note.startsWith("its") ? "x" : note.includes("line") ? "y" : "order";
          expect(written).toEqual({ x: "", y: "", order: "", [at]: "Acme" });
        }),
      );

      it.each([
        ["count", { qty: 6 }],
        ["price", { qty: 5, unitPrice: 46, overrideReason: "Acme" }],
      ])("a changed %s beside the note is refused as before, and nothing is kept", (_n, change) =>
        switched(false, async () => {
          const f = await twoPrices("DELIVERED", ["SENT", "SENT"]);
          const before = await everything();
          const items = [{ id: f.x, action: "UPDATE", notes: "Acme", ...change }];
          const { ask: asks, save: saves } = both(f.o, { items });
          for (const res of [await asks(), await saves()]) {
            expect(res.status).toBe(409);
            expect(res.body).toMatchObject({
              code: "ORDER_INVOICES_NEED_REVIEW",
              reason: "SHARED_LINE",
            });
          }
          expect(await everything()).toEqual(before);
        }),
      );
    });
  });

  it.each([
    ["not delivered, draft invoice", "PENDING", "DRAFT", { qty: 6 }, 70],
    ["not delivered, sent invoice", "PENDING", "SENT", { qty: 4, unitPrice: 12 }, 58],
    ["delivered, sent invoice", "DELIVERED", "SENT", { qty: 6 }, 70],
    ["delivered, price down", "DELIVERED", "SENT", { qty: 4, unitPrice: 8 }, 42],
  ])("the invoice-first switch on, %s", async (_name, status, sent, change, total) => {
    const keys = ["invoice_edit_moves_stock", "invoice_edit_before_delivery"];
    const featureConfig = {
      getEffectiveMode: jest.fn(async (_t: string, key: string) =>
        keys.includes(key) ? "on" : "unset",
      ),
    };
    const were = [w.orders.featureConfig, invoices.featureConfig];
    Object.assign(w.orders, { featureConfig });
    Object.assign(invoices, { featureConfig });
    try {
      const o = await sell(
        [
          { productId: await product(), qty: 4, unitPrice: 10 },
          { productId: await product({ pricePerUnit: 5 }), qty: 2, unitPrice: 5 },
        ],
        { status },
      );
      const lines = await linesOf(o);
      if (status === "DELIVERED")
        for (const l of lines)
          await w.prisma.orderItem.update({
            where: { id: l.id },
            data: { deliveredQty: l.qty, status: "DELIVERED" },
          });
      const ids = lines.map((l) => l.id);
      await bill(o, ids, { status: sent, sentAt: sent === "SENT" ? new Date() : null });
      const body = { items: [{ id: ids[0], ...change }], ackSentRevert: true };
      expect((await askThenSave(o, body)).total).toBe(total);
      expect(featureConfig.getEffectiveMode).toHaveBeenCalledWith(w.tenantId, keys[0]);
    } finally {
      [w.orders.featureConfig, invoices.featureConfig] = were;
    }
  });

  describe("beside a real Save", () => {
    const open = async () => {
      const o = await sell([{ productId: await product(), qty: 1, unitPrice: 10 }]);
      return { o, id: (await linesOf(o))[0].id };
    };
    /** Holds the Order row, starts `run`, waits until it queues on the row, lets go. */
    const whileHeld = async (o: string, run: () => Promise<unknown>[]) => {
      const c = await w.pool.connect();
      try {
        await c.query("BEGIN");
        await c.query(`SELECT id FROM "Order" WHERE id = $1 FOR UPDATE`, [o]);
        const all = Promise.allSettled(run());
        await waitForBlockedSession(w.prisma);
        await c.query("COMMIT");
        return await all;
      } finally {
        c.release();
      }
    };
    /**
     * Notes what an edit that holds a connection asks for beside it: a statement on the plain client, or a transaction of
     * its own. Ten of those at once used up the pool (5.3 s). Counted, not timed: a busy machine is slow without them too.
     */
    const noteSecondConnections = () => {
      const db = w.prisma as any;
      const pool = db.pgPool;
      const { query, connect } = pool;
      const { tenantTransaction } = db;
      const inTx = new AsyncLocalStorage<boolean>();
      const second = new Set<string>();
      const limit = Error.stackTraceLimit;
      Error.stackTraceLimit = 60;
      const noted = (run: any, what: (a: any[]) => string) =>
        function (...a: any[]) {
          if (inTx.getStore()) {
            const at = (new Error().stack ?? "").split("\n").filter((l) => /api.src/.test(l));
            second.add(`${what(a)} ${at[1] ?? ""}`);
          }
          return run.apply(pool, a);
        };
      db.tenantTransaction = (fn: any, o: any) =>
        tenantTransaction.call(db, (tx: any) => inTx.run(true, () => fn(tx)), o);
      pool.query = noted(query, (a) => String(a[0]?.text ?? a[0]).slice(0, 90));
      pool.connect = noted(connect, () => "another transaction");
      const stop = () => {
        Object.assign(pool, { query, connect });
        db.tenantTransaction = tenantTransaction;
        Error.stackTraceLimit = limit;
      };
      return { second, stop };
    };
    it("ten asks and a Save on one order: the Save lands, the next ask is right", async () => {
      const { o, id } = await open();
      const all = await whileHeld(o, () => [
        ...Array.from({ length: 5 }, () => ask(o, { items: [{ id, qty: 7 }] })),
        save(o, { items: [{ id, qty: 3 }] }),
        ...Array.from({ length: 5 }, () => ask(o, { items: [{ id, qty: 8 }] })),
      ]);
      expect(all[5].status).toBe("fulfilled");
      expect((await stored(o)).total).toBe(30);
      expect((await ask(o, { items: [{ id, qty: 9 }] })).total).toBe(90);
    });
    it("ten asks at once on ten orders, then a Save on another: every ask answers, the Save lands", async () => {
      const open10: Awaited<ReturnType<typeof open>>[] = [];
      for (let i = 0; i < 10; i++) {
        const made = await open();
        await bill(made.o, [made.id]);
        open10.push(made);
      }
      const other = await open();
      const { second, stop } = noteSecondConnections();
      const all = open10.map(({ o, id }) => ask(o, { items: [{ id, qty: 7 }] }).catch((e) => e));
      const answers = Promise.all(all).finally(stop);
      await new Promise((done) => setTimeout(done, 60));
      const from = Date.now();
      await save(other.o, { items: [{ id: other.id, qty: 3 }] });
      const took = Date.now() - from;
      process.stdout.write(`W-3683 timing: a Save beside ten asks ${took} ms\n`);
      expect((await answers).map((a) => a.total ?? a.message)).toEqual(Array(10).fill(70));
      expect([...second]).toEqual([]);
    });
    it.each([
      ["a quantity", { qty: 7 }],
      ["a price", { unitPrice: 12, overrideReason: "Agreed" }],
    ])(
      "an ask about %s on a delivered, sent order makes no more statements than before W-3353",
      async (_what, change) => {
        const client = await (w.prisma as any).pgPool.connect();
        const wire = Object.getPrototypeOf(client);
        client.release();
        const query = wire.query;
        let sent: string[] = [];
        try {
          for (const _ of ["settings read", "counted"]) {
            const { o, id } = await open();
            const delivered: any = { status: "DELIVERED", deliveredQty: 1 };
            await w.prisma.order.update({ where: { id: o }, data: { status: "DELIVERED" } });
            await w.prisma.orderItem.updateMany({ where: { orderId: o }, data: delivered });
            await bill(o, [id], { status: "SENT", sentAt: new Date() });
            sent = [];
            wire.query = function (...a: any[]) {
              sent.push(String(a[0]?.text ?? a[0]));
              return query.apply(this, a);
            };
            await ask(o, { items: [{ id, ...change }] });
            wire.query = query;
          }
        } finally {
          wire.query = query;
        }
        const inside = sent.slice(sent.indexOf("BEGIN") + 1, sent.lastIndexOf("ROLLBACK"));
        expect(inside.length).toBeGreaterThan(50); // the edit's own transaction was seen
        expect(sent.length).toBeLessThanOrEqual(168); // master 209080e530 sends the same 168
        expect(inside.length).toBeLessThanOrEqual(150); // the order is locked while these run
      },
    );
    /** The settings as the API builds them, caches empty: what the stubs of `beforeAll` hide (W-3683 cold start). */
    const coldSettings = () => {
      const db = w.prisma;
      const audit = new AuditService(db);
      const overrides = new FeatureOverrideService(db);
      const catalog = new PlanCatalogService(db);
      const entitlements = new EntitlementsService(db, catalog, overrides);
      const featureConfig = new FeatureConfigService(
        db,
        new FeatureConfigStore(db),
        audit,
        {} as any,
        entitlements,
        overrides,
      );
      const systemConfig = new SystemConfigService(
        db,
        new EncryptionService({ get: () => undefined } as any),
      );
      const commissionEngine = new CommissionEngineService(db, entitlements, audit);
      return { entitlements, featureConfig, systemConfig, commissionEngine };
    };
    it("ten asks and a Save right after a restart: all eleven answer, each on one connection, and ten Saves", async () => {
      const open11: Awaited<ReturnType<typeof open>>[] = [];
      for (let i = 0; i < 12; i++) {
        const made = await open();
        await w.prisma.order.update({ where: { id: made.o }, data: { status: "DELIVERED" } });
        await w.prisma.orderItem.updateMany({
          where: { orderId: made.o },
          data: { status: "DELIVERED", deliveredQty: 1 } as any,
        });
        await bill(made.o, [made.id], { status: "SENT", sentAt: new Date() });
        open11.push(made);
      }
      const unplan = await planned();
      const first = open11.pop()!;
      const last = open11.pop()!;
      const orders = w.orders as Row;
      const before = [{ ...orders }, { ...invoices }];
      const keys = Object.keys(coldSettings());
      const { second, stop } = noteSecondConnections();
      try {
        const one = coldSettings();
        Object.assign(orders, one);
        Object.assign(invoices, one);
        await ask(first.o, { items: [{ id: first.id, qty: 7 }] });
        const cold = coldSettings();
        Object.assign(orders, cold);
        Object.assign(invoices, cold);
        const timed = async (run: Promise<any>) => {
          const from = Date.now();
          const got = await run.catch((e) => e);
          return { got: got.total ?? got.message, took: Date.now() - from };
        };
        const all = await Promise.all([
          ...open11.map(({ o, id }) => timed(ask(o, { items: [{ id, qty: 7 }] }))),
          timed(save(last.o, { items: [{ id: last.id, qty: 3 }], ackSentRevert: true })),
        ]);
        process.stdout.write(`W-3683 timing: cold ${all.map((a) => a.took).join(" ")} ms\n`);
        expect(all.slice(0, 10).map((a) => a.got)).toEqual(Array(10).fill(70));
        expect((await stored(last.o)).total).toBe(30);
        const again = coldSettings();
        Object.assign(orders, again);
        Object.assign(invoices, again);
        const saves = await Promise.all(
          open11.map(({ o, id }) =>
            timed(save(o, { items: [{ id, qty: 7 }], ackSentRevert: true })),
          ),
        );
        process.stdout.write(
          `W-3683 timing: cold Saves ${saves.map((a) => a.took).join(" ")} ms\n`,
        );
        for (const { o } of open11) expect((await stored(o)).total).toBe(70);
        expect([...second]).toEqual([]);
      } finally {
        stop();
        for (const k of keys) {
          orders[k] = before[0][k];
          invoices[k] = before[1][k];
        }
        await unplan();
      }
    }, 60_000);
    it("a Save that meets an ask holding the order and its sent invoice waits and lands", async () => {
      const { o, id } = await open();
      await bill(o, [id], { status: "SENT", sentAt: new Date() });
      const follow = invoices.reconcileOrderDraftInvoice;
      let atLastStep = () => undefined as void;
      let letGo = () => undefined as void;
      const reached = new Promise<void>((done) => (atLastStep = done));
      const released = new Promise<void>((done) => (letGo = done));
      // the ask stands at its last step, every lock taken, until the Save queues behind it
      invoices.reconcileOrderDraftInvoice = async (...a: any[]) => {
        invoices.reconcileOrderDraftInvoice = follow;
        atLastStep();
        await released;
        return follow.apply(invoices, a);
      };
      try {
        const asking = ask(o, { items: [{ id, qty: 7 }] });
        await Promise.race([reached, asking]);
        const saving = save(o, { items: [{ id, qty: 3 }], ackSentRevert: true });
        await waitForBlockedSession(w.prisma);
        letGo();
        expect((await asking).total).toBe(70);
        await saving;
      } finally {
        letGo();
        invoices.reconcileOrderDraftInvoice = follow;
      }
      expect((await stored(o)).total).toBe(30);
    });
    it("an ask that can't get the order gives up after 5 s, once", async () => {
      const { o, id } = await open();
      const c = await w.pool.connect();
      const t0 = Date.now();
      try {
        await c.query("BEGIN");
        await c.query(`SELECT id FROM "Order" WHERE id = $1 FOR UPDATE`, [o]);
        expect(isRawLockTimeout(await ask(o, { items: [{ id, qty: 7 }] }).catch((e) => e))).toBe(
          true,
        );
      } finally {
        await c.query("ROLLBACK");
        c.release();
      }
      expect(Date.now() - t0).toBeLessThan(9_000);
    });
  });

  it.each([
    [1, 1_000],
    [10, 1_000],
    [50, 3_000],
  ])(
    "%i changed lines are answered in time",
    async (n, most) => {
      const lines: Row[] = [];
      for (let i = 0; i < n; i++) lines.push({ productId: await product(), qty: 1, unitPrice: 10 });
      const o = await sell(lines);
      const items = (await linesOf(o)).map((l) => ({ id: l.id, qty: 2, unitPrice: 9 }));
      const took: number[] = [];
      for (let i = 0; i < 5; i++) {
        const t0 = Date.now();
        await ask(o, { items });
        took.push(Date.now() - t0);
      }
      process.stdout.write(`W-3683 timing: ${n} lines ${took.join(" ")} ms\n`);
      expect([...took].sort((a, b) => a - b)[2]).toBeLessThan(most);
    },
    60_000,
  );
});
