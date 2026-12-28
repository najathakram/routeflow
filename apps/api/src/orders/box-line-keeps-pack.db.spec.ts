/**
 * W-3100 part A, real Postgres, through the real doors: a box line keeps the pack and the price it was SOLD at when a
 * customer or a driver saves the order after the product's pack changed. Before: every line was split again at the
 * product's pack of today, so one box of 24 at 60.00 became 24 singles at 60.00 = 1,440.00 on a save nobody typed a
 * price in. SAFETY: one throwaway `qa-w3100a-*` tenant (`assertTestTenant` in `buildOrderStockWorld`), wiped in `afterAll`.
 */
jest.mock("../invoices/invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({ getOrGenerate: jest.fn() })),
}));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));

import { describeDb } from "../common/testing/db-spec";
import { Logger } from "@nestjs/common";
import { BuyerController } from "../buyer/buyer.controller";
import { NumberingService } from "../import/numbering.service";
import { buildOrderStockWorld } from "../inventory/testing/order-stock-world";
import { InvoicesService } from "../invoices/invoices.service";
import { UpdateFromOrderService } from "../invoices/update-from-order";
import { VariantResolutionService } from "../import/variant-resolution.service";
import { OrderTemplatesService } from "../order-templates/order-templates.service";
import { ProductsService } from "../products/products.service";
import { attachLineEditModes } from "./delivered-line-facts";
import { OrdersController } from "./orders.controller";

/**
 * A waiting order with one box line (24 to the box, 60.00 a box) whose product's pack then changes, and the customer's and
 * the driver's doors that rewrite the whole list. REAL Orders / Invoices services.
 */
const OPENING = 5000;
type StoredLine = Record<string, any>;
/** One box of 24, at 60.00 the box. */
const BOX: StoredLine = { qty: 24, boxes: 1, pieces: 0, unitsPerBox: 24, unitPrice: 60 };

async function buildBoxLineWorld(label: string, specFile: string) {
  Logger.overrideLogger(false);
  const w = await buildOrderStockWorld(label, specFile);
  const T = { tenantId: w.tenantId };
  const state = {
    promos: [] as any[],
    taxRate: null as string | null,
    /** Runs once inside the next save, between its read of the order and its lock. */
    meanwhile: null as null | (() => Promise<unknown>),
  };
  let seq = 0;

  const anyMethod: any = new Proxy(
    {},
    { get: (_t, p) => (p === "then" || typeof p === "symbol" ? undefined : jest.fn()) },
  );
  const config = {
    get: async (key: string) => {
      const other = state.meanwhile;
      state.meanwhile = null;
      await other?.();
      return /tax/i.test(key) ? state.taxRate : null;
    },
    getAll: async () => ({}),
  };
  const noRestriction = { assertLinesSellable: async () => undefined };
  const licensed = {
    assertAuthorizedOrThrow: async () => undefined,
    checkAuthorized: async () => ({ blocked: [] }),
  };
  const invoices: any = Object.assign(Object.create(InvoicesService.prototype), {
    prisma: w.prisma,
    creditNotes: {
      settleOrderCreditsInTx: async () => ({ applied: 0, unapplied: 0 }),
      autoApplyOldestCreditsInTx: async () => ({ applied: 0, invoiceStatus: null }),
      releaseInvoiceCreditsInTx: async () => [],
    },
    authority: { can: async () => false },
    entitlements: { hasFlag: async () => false },
    ledger: anyMethod,
    gateway: anyMethod,
    systemConfig: config,
    numbering: new NumberingService(w.prisma),
    sellingRestrictions: noRestriction,
    authGuard: licensed,
    commissionEngine: {
      syncInvoiceCommissionSafe: async () => undefined,
      syncOrderInvoices: async () => undefined,
    },
    logger: new Logger(label),
  });
  const fromOrder = new UpdateFromOrderService(w.prisma as any, invoices);
  Object.assign(w.orders, {
    invoicesService: invoices,
    fromOrder,
    systemConfig: config,
    promotionsService: { activeForCatalog: async () => state.promos },
    oversellReader: { read: async () => ({ allowOversell: true }) },
  });

  const buyer: any = { ...w.jwt, role: "CUSTOMER" };
  const du = await w.prisma.user.create({
    data: { ...T, email: `d-${w.slug}@example.invalid`, username: `d-${w.slug}`, role: "DRIVER" },
  });
  const driverId = (await w.prisma.driver.create({ data: { ...T, userId: du.id } })).id;
  const driver: any = { ...w.jwt, sub: du.id, username: du.username, role: "DRIVER" };
  const controller = (() => {
    const deps: any[] = Array.from({ length: 19 }, () => ({}));
    deps[7] = w.orders;
    deps[16] = w.prisma;
    return new (BuyerController as any)(...deps) as any;
  })();

  const pieces = (l: StoredLine) => Number(l.qty);

  /** A waiting order whose lines (of ONE product, 24 to the box at 60.00) took their goods off the shelf. */
  async function sell(lines: StoredLine[] = [BOX], order: Record<string, unknown> = {}) {
    // one open order per customer, so the cart folds into this one
    await w.prisma.order.updateMany({
      where: { customerId: w.customerId },
      data: { status: "CANCELLED" },
    });
    const p = await w.product(`box${++seq}`, OPENING);
    const other = await w.product(`other${++seq}`, OPENING); // 5.00 each
    await w.prisma.product.update({
      where: { id: p },
      data: { unitsPerBox: 24, pricePerUnit: 60 },
    });
    const rows = lines.map((l, i) => {
      const k = l.boxes == null ? l.qty : l.boxes - (l.promoFreeUnits ?? 0) + l.pieces / 24;
      return {
        subtotal: Math.round(l.unitPrice * k * 100) / 100,
        priceType: "STANDARD",
        position: i,
        createdAt: new Date(Date.now() - (lines.length - i) * 60_000),
        ...l,
        ...T,
        productId: p,
      };
    });
    const total = rows.reduce((n, r) => n + r.subtotal, 0);
    const [o] = await w.prisma.order.createManyAndReturn({
      data: [
        {
          ...T,
          customerId: w.customerId,
          orderNumber: `ORD-${w.slug}-${++seq}`,
          status: "PENDING",
          subtotal: total,
          tax: 0,
          total,
          ...order,
        } as any,
      ],
    });
    await w.prisma.orderItem.createManyAndReturn({
      data: rows.map((r) => ({ ...r, orderId: o.id })) as any,
    });
    const taken = lines.reduce((n, l) => n + pieces(l), 0);
    await w.prisma.product.update({ where: { id: p }, data: { currentStock: OPENING - taken } });
    await w.prisma.stockMovement.create({
      data: {
        ...T,
        productId: p,
        type: "SALE",
        quantity: -taken,
        stockAfter: OPENING - taken,
        notes: "CREATE",
        reference: o.id,
      } as any,
    });
    return { id: o.id, p, other };
  }
  type Sold = Awaited<ReturnType<typeof sell>>;

  const repack = (x: Sold, unitsPerBox: number | null, pricePerUnit = 60) =>
    w.prisma.product.update({ where: { id: x.p }, data: { unitsPerBox, pricePerUnit } });

  const linesOf = (x: Sold) =>
    w.prisma.orderItem.findMany({
      where: { orderId: x.id, status: { not: "CANCELLED" } },
      orderBy: [{ position: "asc" }, { id: "asc" }],
    });
  const boxLines = async (x: Sold) => (await linesOf(x)).filter((l) => l.productId === x.p);

  /** The customer's order page: every line named; `qtys` replaces the quantities of the box lines (0 = taken off). */
  const page = async (x: Sold, qtys?: number[], extra: any[] = []) => {
    let n = 0;
    const items = (await linesOf(x)).map((l) => ({
      orderItemId: l.id,
      productId: l.productId!,
      qty: (l.productId === x.p ? qtys?.[n++] : undefined) ?? Number(l.qty),
    }));
    return w.inTenant(() =>
      w.orders.updateOrderItems(
        x.id,
        { items: [...items.filter((i) => i.qty > 0), ...extra], namesLines: true },
        buyer,
        { buyerLineIds: true },
      ),
    );
  };
  /** The customer's cart, folded into the waiting order. */
  const cart = (x: Sold, items: any[] = [{ productId: x.other, qty: 1 }], key?: string) =>
    w.inTenant(() =>
      controller.createOrder(
        { items },
        {
          tenantId: w.tenantId,
          tenantSlug: w.slug,
          customerId: w.customerId,
          userId: buyer.sub,
          role: "CUSTOMER",
        },
        key,
      ),
    );
  /** Staff "New order", merged into the waiting order. */
  const staffController = new (OrdersController as any)(w.orders, {}, {}, {}, {});
  const newOrder = (x: Sold, items: any[] = [{ productId: x.other, qty: 1 }], key?: string) =>
    w.inTenant(() =>
      staffController.create(
        { customerId: w.customerId, items, mergeChoice: "merge" },
        { ...w.jwt },
        key,
      ),
    );
  /** The office's order page: per-line changes, and lines without an id are added. */
  const office = (x: Sold, items: any[], user: any = w.jwt) =>
    w.inTenant(() => w.orders.updateOrderItems(x.id, { items } as any, user));
  /** Puts the order on the driver's run. */
  const load = async (x: Sold) => {
    const route = await w.prisma.route.create({ data: { ...T, name: `r${++seq}` } });
    const run = await w.prisma.routeRun.create({
      data: {
        ...T,
        routeId: route.id,
        scheduledDate: new Date(),
        status: "IN_PROGRESS",
        driverId,
      },
    });
    const stop = await w.prisma.routeStop.create({
      data: { ...T, routeId: route.id, stopNumber: 1, customerId: w.customerId },
    });
    const runStop = await w.prisma.routeRunStop.create({
      data: {
        ...T,
        routeRunId: run.id,
        routeStopId: stop.id,
        stopNumber: 1,
        status: "PENDING",
      },
    });
    await w.prisma.order.update({
      where: { id: x.id },
      data: { routeRunId: run.id, routeRunStopId: runStop.id },
    });
    return runStop.id;
  };
  /** An add asked for at the stop, approved by the office. */
  const atStop = async (x: Sold, payload: Record<string, unknown>, productId = x.p) => {
    const routeRunStopId = await load(x);
    const cr = await w.prisma.changeRequest.create({
      data: {
        ...T,
        orderId: x.id,
        routeRunStopId,
        type: "ADD_ITEM",
        productId,
        payload: { productId, ...payload } as any,
        requestedById: buyer.sub,
        requestedByRole: "CUSTOMER",
      } as any,
    });
    return w.inTenant(() => w.orders.approveChangeRequestAtStop(cr.id, w.jwt, null));
  };
  /** The driver app's full list: with line ids it is a line-by-line edit, without them it rewrites the list. */
  const drive = async (x: Sold, o: { ids: boolean; qtys?: number[]; reverse?: boolean }) => {
    await load(x);
    let n = 0;
    const items = (await linesOf(x)).map((l) => ({
      ...(o.ids ? { id: l.id } : {}),
      productId: l.productId!,
      qty: (l.productId === x.p ? o.qtys?.[n++] : undefined) ?? Number(l.qty),
    }));
    if (o.reverse) items.reverse();
    return w.inTenant(() =>
      w.orders.updateOrderItems(x.id, { replaceAll: true, items } as any, driver),
    );
  };
  const cancel = (x: Sold) =>
    w.inTenant(() => w.orders.changeStatus(x.id, { status: "CANCELLED" } as any, w.jwt));

  /** Delivered by the office (taken off the run first: a stop's own delivery belongs to the driver). */
  const deliver = async (x: Sold) => {
    await w.prisma.order.update({
      where: { id: x.id },
      data: { routeRunId: null, routeRunStopId: null },
    });
    await w.inTenant(async () => {
      await w.orders.changeStatus(x.id, { status: "CONFIRMED" } as any, w.jwt);
      await w.orders.changeStatus(x.id, { status: "DELIVERED" } as any, w.jwt);
    });
  };

  const totalOf = async (x: Sold) =>
    Number((await w.prisma.order.findUniqueOrThrow({ where: { id: x.id } })).total);
  /** "boxes+pieces/pack @price xfree type =money" of each line of the boxed product, in list order. */
  const read = async (x: Sold) =>
    (await boxLines(x)).map(
      (l) =>
        `${l.boxes == null ? Number(l.qty) : `${l.boxes}+${l.pieces}/${l.unitsPerBox}`} @${Number(l.unitPrice)}` +
        `${l.promoFreeUnits ? ` free ${l.promoFreeUnits}` : ""} ${l.priceType} =${Number(l.subtotal)}`,
    );

  return {
    ...w,
    T,
    state,
    invoices,
    fromOrder,
    buyer,
    driver,
    sell,
    repack,
    linesOf,
    boxLines,
    page,
    cart,
    newOrder,
    office,
    load,
    atStop,
    drive,
    cancel,
    deliver,
    totalOf,
    read,
  };
}
type BoxLineWorld = Awaited<ReturnType<typeof buildBoxLineWorld>>;

const DEAL = {
  priceType: "DISCOUNTED",
  originalPrice: 60,
  overrideReason: "deal",
  overriddenBy: "staff",
};
const PERCENT = [{ id: "pr", type: "PERCENT", value: 25, minQty: null, scope: "ALL" }];
const BUY2GET1 = [{ id: "b", type: "BUY_N_GET_M", value: 1, minQty: 2, scope: "ALL" }];
const FROM48 = [{ id: "q", type: "QTY_BREAK", value: 25, minQty: 48, scope: "ALL" }];
const THREE = { ...BOX, qty: 72, boxes: 3, promoFreeUnits: 1, priceType: "PROMO" }; // 2 paid boxes = 120.00

describeDb("W-3100: a box line keeps the pack it was sold in", () => {
  let w: BoxLineWorld;
  type Sold = Awaited<ReturnType<BoxLineWorld["sell"]>>;
  beforeAll(async () => {
    w = await buildBoxLineWorld("w3100a", "box-line-keeps-pack.db.spec.ts");
  }, 120_000);
  afterAll(async () => w?.cleanup(), 120_000);
  beforeEach(() => {
    w.state.promos = [];
    w.state.taxRate = null;
    w.state.meanwhile = null;
  });

  /** After the door: the lines, the same again after an untouched save, then a cancel gives every piece back. */
  async function settled(x: Sold, lines: string[], total: number) {
    expect(await w.read(x)).toEqual(lines);
    expect(await w.totalOf(x)).toBe(total);
    await w.page(x);
    expect(await w.read(x)).toEqual(lines);
    expect(await w.totalOf(x)).toBe(total);
    const held = (await w.boxLines(x)).reduce((n, l) => n + Number(l.qty), 0);
    expect(await w.stockOf(x.p)).toBe(OPENING - held);
    await w.cancel(x);
    expect(await w.stockOf(x.p)).toBe(OPENING);
  }

  describe("the customer's order page, nothing changed", () => {
    it.each([
      ["pack cleared (was 1,440.00)", null, 60],
      ["24 to 12 (was 120.00)", 12, 60],
      ["24 to 48 (was 30.00)", 48, 60],
      ["24 to 12 and the price halved", 12, 30],
      ["pack cleared, price 2.50", null, 2.5],
    ])("%s: 60.00", async (_name, pack, price) => {
      const x = await w.sell();
      await w.repack(x, pack, price);
      await w.page(x);
      await settled(x, ["1+0/24 @60 STANDARD =60"], 60);
    });

    it.each<[string, StoredLine, string, number]>([
      [
        "loose pieces only (was 720.00)",
        { ...BOX, qty: 12, boxes: 0, pieces: 12 },
        "0+12/24 @60 STANDARD =30",
        30,
      ],
      [
        "no pack on the line, its split says 24 (was 1,440.00)",
        { ...BOX, unitsPerBox: null },
        "1+0/24 @60 STANDARD =60",
        60,
      ],
      [
        "agreed 50.00 (was 1,440.00)",
        { ...BOX, ...DEAL, unitPrice: 50 },
        "1+0/24 @50 DISCOUNTED =50",
        50,
      ],
    ])("%s", async (_name, line, after, total) => {
      const x = await w.sell([line]);
      await w.repack(x, null);
      await w.page(x);
      await settled(x, [after], total);
    });

    it("an agreed price keeps its reason, its list price and who gave it", async () => {
      const x = await w.sell([{ ...BOX, ...DEAL, unitPrice: 50 }]);
      await w.repack(x, 12);
      await w.page(x);
      const [l] = await w.boxLines(x);
      expect({ ...l, originalPrice: Number(l.originalPrice) }).toMatchObject(DEAL);
    });

    it("a promotion price of 45.00 stays 45.00 (was 1,080.00)", async () => {
      w.state.promos = PERCENT;
      const x = await w.sell([{ ...BOX, unitPrice: 45, priceType: "PROMO", originalPrice: 60 }]);
      await w.repack(x, null);
      await w.page(x);
      await settled(x, ["1+0/24 @45 PROMO =45"], 45);
    });

    it("buy 2 get 1 on 3 boxes stays 120.00 (was 2,880.00)", async () => {
      w.state.promos = BUY2GET1;
      const x = await w.sell([THREE]);
      await w.repack(x, null);
      await w.page(x);
      await settled(x, ["3+0/24 @60 free 1 PROMO =120"], 120);
    });
  });

  describe("the customer's order page, a new quantity stays in the line's own pack", () => {
    it.each([
      [48, "2+0/24 @60 STANDARD =120", 120],
      [25, "1+1/24 @60 STANDARD =62.5", 62.5],
      [12, "0+12/24 @60 STANDARD =30", 30],
    ])("24 pieces to %i (was that many singles at 60.00)", async (qty, after, total) => {
      const x = await w.sell();
      await w.repack(x, null);
      await w.page(x, [qty]);
      await settled(x, [after], total);
    });

    it.each([
      ["3 boxes to 6: 2 free", THREE, 144, "6+0/24 @60 free 2 PROMO =240", 240],
      ["3 boxes to 2: none free", THREE, 48, "2+0/24 @60 STANDARD =120", 120],
      [
        "2 boxes to 3: the first free box",
        { ...BOX, qty: 48, boxes: 2 },
        72,
        "3+0/24 @60 free 1 PROMO =120",
        120,
      ],
    ])("free goods are worked out again: %s", async (_name, line, qty, after, total) => {
      w.state.promos = BUY2GET1;
      const x = await w.sell([line]);
      await w.repack(x, null);
      await w.page(x, [qty]);
      await settled(x, [after], total);
    });

    const PROMO45 = { ...BOX, unitPrice: 45, priceType: "PROMO", originalPrice: 60 };
    it.each<[string, any[], StoredLine, number, string, number]>([
      ["25% off from 48 pieces, 24 to 48", FROM48, BOX, 48, "2+0/24 @45 PROMO =90", 90],
      [
        "break price 45.00, 2 boxes to 1",
        FROM48,
        { ...PROMO45, qty: 48, boxes: 2 },
        24,
        "1+0/24 @60 STANDARD =60",
        60,
      ],
      ["promotion ended, 24 to 48", [], PROMO45, 48, "2+0/24 @60 STANDARD =120", 120],
      ["buy 2 get 1 ended, 3 boxes to 6", [], THREE, 144, "6+0/24 @60 free 1 STANDARD =300", 300],
      ["buy 2 get 1 ended, 3 boxes unchanged", [], THREE, 72, "3+0/24 @60 free 1 PROMO =120", 120],
      [
        "loose pieces only added",
        FROM48,
        { ...BOX, qty: 47, pieces: 23 },
        48,
        "2+0/24 @45 PROMO =90",
        90,
      ],
      [
        "the customer's own price, 25% off from 48",
        FROM48,
        { ...BOX, unitPrice: 50, priceType: "SPECIAL", originalPrice: 60 },
        25,
        "1+1/24 @50 SPECIAL =52.08",
        52.08,
      ],
    ])("today's promotions: %s", async (_name, promos, line, qty, after, total) => {
      w.state.promos = promos;
      const x = await w.sell([line]);
      await w.repack(x, null);
      await w.page(x, [qty]);
      await settled(x, [after], total);
      if (line.priceType === "SPECIAL") return;
      const unmoved = await w.sell([line]);
      await w.page(unmoved, [qty]);
      await settled(unmoved, [after], total);
    });

    it("an agreed price earns no free goods on top", async () => {
      w.state.promos = BUY2GET1;
      const x = await w.sell([{ ...BOX, ...DEAL, unitPrice: 50 }]);
      await w.repack(x, null);
      await w.page(x, [72]);
      await settled(x, ["3+0/24 @50 DISCOUNTED =150"], 150);
    });
  });

  describe("other doors", () => {
    it("the cart adds another product: 65.00 (was 1,445.00)", async () => {
      const x = await w.sell();
      await w.repack(x, null);
      await w.cart(x);
      await settled(x, ["1+0/24 @60 STANDARD =60"], 65);
    });

    it.each([true, false])(
      "the driver's full list, line ids %s: 60.00 (without them it was 1,440.00)",
      async (ids) => {
        const x = await w.sell();
        await w.repack(x, null);
        await w.drive(x, { ids });
        expect(await w.read(x)).toEqual(["1+0/24 @60 STANDARD =60"]);
        expect(await w.totalOf(x)).toBe(60);
        await w.drive(x, { ids, qtys: [48] });
        expect(await w.read(x)).toEqual(["2+0/24 @60 STANDARD =120"]);
      },
    );
  });

  describe("the same product added after its pack changed opens its own line, the old one stays as sold", () => {
    const old = "1+0/24 @60 STANDARD =60";
    /** What one more is, by door and by the pack today. A bare staff scan is a loose piece (REG-B199). */
    const doors: Array<[string, (x: Sold) => Promise<unknown>, Record<string, string>]> = [
      [
        "the customer's cart",
        (x) => w.cart(x, [{ productId: x.p, qty: 1 }]),
        {
          null: "1 @60 STANDARD =60",
          12: "1+0/12 @60 STANDARD =60",
          48: "1+0/48 @60 STANDARD =60",
        },
      ],
      [
        "staff New order, merged",
        (x) => w.newOrder(x, [{ productId: x.p, qty: 1 }]),
        {
          null: "1 @60 STANDARD =60",
          12: "0+1/12 @60 STANDARD =5",
          48: "0+1/48 @60 STANDARD =1.25",
        },
      ],
      [
        "an add at the stop, approved",
        (x) => w.atStop(x, { qty: 1 }),
        {
          null: "1 @60 STANDARD =60",
          12: "1+0/12 @60 STANDARD =60",
          48: "1+0/48 @60 STANDARD =60",
        },
      ],
      [
        "the office's order page",
        (x) => w.office(x, [{ productId: x.p, qty: 1 }]),
        {
          null: "1 @60 STANDARD =60",
          12: "1+0/12 @60 STANDARD =60",
          48: "1+0/48 @60 STANDARD =60",
        },
      ],
      [
        "the driver",
        async (x) => {
          await w.load(x);
          const listed = (await w.linesOf(x)).map((l) => ({ id: l.id, qty: Number(l.qty) }));
          await w.office(x, [...listed, { productId: x.p, qty: 1 }], w.driver);
        },
        {
          null: "1 @60 STANDARD =60",
          12: "1+0/12 @60 STANDARD =60",
          48: "1+0/48 @60 STANDARD =60",
        },
      ],
    ];
    const before: Array<[string, (x: Sold) => Promise<unknown>]> = [
      ["at once", async () => undefined],
      ["after a plain save", (x) => w.page(x)],
    ];
    it.each(
      doors.flatMap(([door, add, one]) =>
        before.flatMap(([when, first]) =>
          [null, 12, 48].map((pack) => ({ door, when, pack, add, first, one: one[`${pack}`] })),
        ),
      ),
    )("$door, $when, pack today $pack", async ({ add, first, pack, one }) => {
      const x = await w.sell();
      await w.repack(x, pack);
      await first(x);
      await add(x);
      await settled(x, [old, one], 60 + Number(one.split("=")[1]));
    });

    it("the next add of it goes into the new line, never the old one", async () => {
      const x = await w.sell();
      await w.repack(x, 12);
      await w.cart(x, [{ productId: x.p, qty: 1 }]);
      await w.cart(x, [{ productId: x.p, qty: 1 }]);
      await w.newOrder(x, [{ productId: x.p, qty: 12, boxes: 1, pieces: 0 }]);
      await w.atStop(x, { qty: 1 });
      await settled(x, [old, "4+0/12 @60 STANDARD =240"], 300);
    });

    it("a box of the OLD size, filed before the change, joins the old line", async () => {
      const x = await w.sell();
      await w.repack(x, 12);
      await w.newOrder(x, [{ productId: x.p, qty: 24, boxes: 1, pieces: 0 }]);
      await settled(x, ["2+0/24 @60 STANDARD =120"], 120);
    });

    it.each(["cart", "newOrder"] as const)(
      "the same %s sent twice adds nothing twice",
      async (door) => {
        const x = await w.sell();
        await w.repack(x, null);
        const items = [{ productId: x.p, qty: 1 }];
        await w[door](x, items, `key-${door}`);
        await w[door](x, items, `key-${door}`);
        await settled(x, [old, "1 @60 STANDARD =60"], 120);
      },
    );

    it.each<[string, StoredLine, string]>([
      ["agreed 50.00", { ...BOX, ...DEAL, unitPrice: 50 }, "1+0/24 @50 DISCOUNTED =50"],
      ["buy 2 get 1 on 3 boxes", THREE, "3+0/24 @60 free 1 PROMO =120"],
    ])("a staff merge leaves a line of %s as it is", async (_name, line, after) => {
      const x = await w.sell([line]);
      await w.repack(x, null, 2.5);
      await w.newOrder(x);
      expect(await w.read(x)).toEqual([after]);
      await w.newOrder(x, [{ productId: x.p, qty: 4 }]);
      await settled(x, [after, "4 @2.5 STANDARD =10"], Number(after.split("=")[1]) + 15);
    });
  });

  describe("an add that names no box: loose pieces, or a count with an empty split", () => {
    const old = "1+0/24 @60 STANDARD =60";
    const EMPTY = { qty: 2, boxes: 0, pieces: 0 };
    const LOOSE = { qty: 12, boxes: 0, pieces: 12 };
    const cases = [null, 12, 48].flatMap((pack) =>
      (["at once", "after a plain save"] as const).map((when) => ({ pack, when })),
    );
    const sold = async ({ pack, when }: (typeof cases)[number]) => {
      const x = await w.sell();
      await w.repack(x, pack);
      if (when === "after a plain save") await w.page(x);
      return x;
    };
    /** These lines and this total: now, after each of two plain saves, and once delivered, with the shelf to match. */
    async function holds(x: Sold, lines: string[], total: number, pieces: number) {
      for (const step of [async () => undefined, w.page, w.page, w.deliver]) {
        await step(x);
        expect(await w.read(x)).toEqual(lines);
        expect(await w.totalOf(x)).toBe(total);
        expect(await w.stockOf(x.p)).toBe(OPENING - pieces);
      }
    }
    const byCart = (x: Sold) => w.cart(x, [{ productId: x.p, ...EMPTY }]);
    const byNewOrder = (x: Sold) => w.newOrder(x, [{ productId: x.p, ...EMPTY }]);
    const byStop = (x: Sold) => w.atStop(x, EMPTY);
    const byOffice = (x: Sold) => w.office(x, [{ productId: x.p, ...EMPTY }]);
    const byDriver = async (x: Sold) => {
      await w.load(x);
      const listed = (await w.linesOf(x)).map((l) => ({ id: l.id, qty: Number(l.qty) }));
      await w.office(x, [...listed, { productId: x.p, ...EMPTY }], w.driver);
    };
    const merging: Array<[string, (x: Sold) => Promise<unknown>]> = [
      ["the customer's cart", byCart],
      ["staff New order, merged", byNewOrder],
      ["an add at the stop", byStop],
    ];
    const adding: typeof merging = [
      ["the office's order page", byOffice],
      ["the driver", byDriver],
    ];

    it.each(cases)(
      "12 loose pieces at the stop join the box line, $when, pack today $pack",
      async (c) => {
        const x = await sold(c);
        await w.atStop(x, LOOSE);
        await holds(x, ["1+12/24 @60 STANDARD =90"], 90, 36);
      },
    );

    it("the pack emptied, singles bought since: loose pieces still go to the box line, a count to the singles", async () => {
      const x = await sold({ pack: null, when: "at once" });
      await w.cart(x, [{ productId: x.p, qty: 1 }]);
      await w.atStop(x, LOOSE);
      await w.atStop(x, EMPTY);
      await holds(x, ["1+12/24 @60 STANDARD =90", "3 @60 STANDARD =180"], 270, 39);
    });

    // R-4683: a line with only a count takes whole boxes only, so loose pieces must never stop at it.
    const COUNT = { qty: 1, boxes: null, pieces: null, unitsPerBox: null, unitPrice: 60 } as any;
    const at = (n: number) => ({ qty: n, boxes: 0, pieces: n });
    /** The box line's money after `n` loose pieces: 2.50 each, whatever the pack is today. */
    const boxPlus = (n: number) =>
      `${1 + Math.floor(n / 24)}+${n % 24}/24 @60 STANDARD =${60 + 2.5 * n}`;
    const second: Array<[string, StoredLine[], (x: Sold) => Promise<unknown>]> = [
      ["the box line first", [BOX, COUNT], async () => undefined],
      ["the count line first", [COUNT, BOX], async () => undefined],
      [
        "the count added on the page",
        [BOX],
        (x) => w.page(x, undefined, [{ productId: x.p, qty: 1 }]),
      ],
    ];
    it.each(
      second.flatMap(([name, lines, then]) =>
        cases.flatMap((c) => [5, 12, 24].map((n) => ({ ...c, name, lines, then, n }))),
      ),
    )(
      "$n loose pieces beside a line with only a count, $name, $when, pack today $pack",
      async ({ lines, then, n, pack, when }) => {
        const x = await w.sell(lines);
        await w.repack(x, pack, 2.5 * (pack ?? 1));
        if (when === "after a plain save") await w.page(x);
        await then(x);
        const was = await w.totalOf(x);
        const shelf = Number(await w.stockOf(x.p));
        await w.atStop(x, at(n));
        // whole boxes of today's pack go to the count line, anything else to the box line: 2.50 a piece either way,
        // but for a count line not saved since, which still has its own 60.00 a box
        const whole = pack !== null && n % pack === 0;
        const each = whole && when === "at once" && lines.length > 1 ? 60 / pack : 2.5;
        expect(await w.totalOf(x)).toBe(was + each * n);
        expect(await w.stockOf(x.p)).toBe(shelf - n);
        if (!whole) expect(await w.read(x)).toContain(boxPlus(n));
        await w.page(x);
        const lines1 = await w.read(x);
        const total1 = await w.totalOf(x);
        expect(lines1).toContain(whole ? old : boxPlus(n));
        await w.page(x);
        await w.deliver(x);
        expect([await w.read(x), await w.totalOf(x)]).toEqual([lines1, total1]);
        expect(await w.stockOf(x.p)).toBe(shelf - n);
      },
    );

    it.each([null, 1])(
      "a count line that still stores its pack of 24 does not stop loose pieces, pack today %s",
      async (pack) => {
        const x = await w.sell([{ ...COUNT, unitsPerBox: 24 }, COUNT]);
        await w.repack(x, pack, 2.5);
        await w.atStop(x, at(5));
        expect(await w.read(x)).toEqual(["1 @60 STANDARD =60", "6 @60 STANDARD =360"]);
        await w.atStop(x, at(24)); // whole boxes of the stored 24 stay a count too, as on master
        expect((await w.read(x))[1]).toBe("30 @60 STANDARD =1800");
      },
    );

    it("every line only a count: pieces that make no whole box are refused, whole boxes are taken", async () => {
      const x = await w.sell([COUNT, COUNT]);
      await w.repack(x, 12, 30);
      await expect(w.atStop(x, at(5))).rejects.toMatchObject({
        response: { code: "MERGE_PACK_MISMATCH" },
      });
      await w.atStop(x, at(12));
      expect(await w.read(x)).toEqual(["2 @60 STANDARD =120", "1 @60 STANDARD =60"]);
    });

    it.each(
      [...merging, ...adding].flatMap(([door, add]) =>
        cases.filter((c) => c.pack === null).map((c) => ({ ...c, door, add })),
      ),
    )("a count of 2 with the pack emptied is 2 singles: $door, $when", async ({ add, ...c }) => {
      const x = await sold(c);
      await add(x);
      await holds(x, [old, "2 @60 STANDARD =120"], 180, 26);
    });

    it.each(
      merging.flatMap(([door, add]) =>
        cases.filter((c) => c.pack !== null).map((c) => ({ ...c, door, add })),
      ),
    )(
      "a count of 2 with an empty split is refused, nothing written: $door, $when, pack today $pack",
      async ({ add, ...c }) => {
        const x = await sold(c);
        await expect(add(x)).rejects.toMatchObject({
          response: { code: "MERGE_PACK_MISMATCH" },
        });
        await holds(x, [old], 60, 24);
      },
    );

    it.each(
      adding.flatMap(([door, add]) =>
        cases.filter((c) => c.pack !== null).map((c) => ({ ...c, door, add })),
      ),
    )(
      "a count of 2 stays 2 of today's boxes, as before: $door, $when, pack today $pack",
      async ({ add, ...c }) => {
        const x = await sold(c);
        await add(x);
        await holds(x, [old, `2+0/${c.pack} @60 STANDARD =120`], 180, 24 + 2 * c.pack!);
      },
    );
  });

  describe("a save that waited while another one landed", () => {
    const TEN = { ...BOX, qty: 240, boxes: 10 };
    const AGREED = { ...BOX, ...DEAL, unitPrice: 10 };
    const agreed = "1+0/24 @10 DISCOUNTED =10";
    it("the office took the 10 boxes off: 11 of them are 660.00, never the other line's 10.00", async () => {
      const x = await w.sell([TEN, AGREED]);
      const [a] = await w.boxLines(x);
      w.state.meanwhile = () => w.office(x, [{ id: a.id, action: "DELETE" }]);
      await w.page(x, [264, 24]);
      expect(await w.read(x)).toEqual(["11+0/24 @60 STANDARD =660", agreed]);
      expect(await w.totalOf(x)).toBe(670);
    });

    it("the other tab took them off (every line re-created): only 11 of them are 660.00", async () => {
      const x = await w.sell([TEN, AGREED], { status: "DRAFT" });
      w.state.meanwhile = () => w.page(x, [0, 24]);
      await w.page(x, [264, 0]);
      expect(await w.read(x)).toEqual(["11+0/24 @60 STANDARD =660"]);
    });

    it("and a cart waited: the agreed line stays 10.00, the others 600.00 and 5.00", async () => {
      const x = await w.sell([TEN, AGREED], { status: "DRAFT" });
      w.state.meanwhile = () => w.page(x, [0, 24]);
      await w.cart(x);
      expect(await w.read(x)).toEqual(["10+0/24 @60 STANDARD =600", agreed]);
      expect(await w.totalOf(x)).toBe(615);
    });

    it.each([
      ["nothing", [], "1+0/24 @60 STANDARD =60", 60],
      ["a promotion on the first save", FROM48, "1+0/24 @60 STANDARD =60", 60],
    ])(
      "two saves, the pack emptied, %s: the line is still one box",
      async (_name, promos, after, total) => {
        w.state.promos = promos;
        const x = await w.sell();
        await w.repack(x, null);
        w.state.meanwhile = () => w.page(x, [48]);
        await w.page(x);
        expect(await w.read(x)).toEqual([after]);
        expect(await w.totalOf(x)).toBe(total);
      },
    );

    it("two lines alike but for the free box: each entry finds its own", async () => {
      w.state.promos = [];
      const x = await w.sell([{ ...THREE, priceType: "STANDARD" }, BOX], { status: "DRAFT" });
      await w.repack(x, null);
      w.state.meanwhile = () => w.page(x);
      await w.page(x);
      expect(await w.read(x)).toEqual([
        "3+0/24 @60 free 1 STANDARD =120",
        "1+0/24 @60 STANDARD =60",
      ]);
    });
  });

  describe("the tax rate moved too: added pieces are their own line, in the old pack, at today's rate", () => {
    const PROMO45 = { ...BOX, unitPrice: 45, priceType: "PROMO", originalPrice: 60 };
    it.each<[string, any[], StoredLine, number, string[]]>([
      ["24 to 48", [], BOX, 48, ["1+0/24 @60 STANDARD =60", "1+0/24 @60 STANDARD =60"]],
      ["24 to 30", [], BOX, 30, ["1+0/24 @60 STANDARD =60", "0+6/24 @60 STANDARD =15"]],
      ["25% off from 48", FROM48, BOX, 48, ["1+0/24 @45 PROMO =45", "1+0/24 @45 PROMO =45"]],
      [
        "a promotion ended",
        [],
        PROMO45,
        48,
        ["1+0/24 @60 STANDARD =60", "1+0/24 @60 STANDARD =60"],
      ],
      [
        "agreed 50.00",
        [],
        { ...BOX, ...DEAL, unitPrice: 50 },
        48,
        ["1+0/24 @50 DISCOUNTED =50", "1+0/24 @60 STANDARD =60"],
      ],
      [
        "72.00 by hand, above the list, 25% off from 48",
        FROM48,
        { ...BOX, ...DEAL, priceType: "MANUAL", unitPrice: 72 },
        48,
        ["1+0/24 @72 MANUAL =72", "1+0/24 @72 MANUAL =72"],
      ],
      [
        "2 boxes to 3, buy 2 get 1",
        BUY2GET1,
        { ...BOX, qty: 48, boxes: 2 },
        72,
        ["2+0/24 @60 free 1 PROMO =60", "1+0/24 @60 PROMO =60"],
      ],
    ])("%s, the same as with an unmoved pack", async (_name, promos, line, qty, after) => {
      w.state.promos = promos;
      const totals: number[] = [];
      for (const pack of [24, null, 12, 48]) {
        const category = await w.prisma.trackedCategory.create({
          data: {
            ...w.T,
            name: `c ${pack} ${Math.random()}`,
            taxType: "PERCENT_OF_SALE",
            rate: 0.15,
            priceIncludesTax: false,
          } as any,
        });
        const sold = { trackedCategoryId: category.id, categoryTaxType: "PERCENT_OF_SALE" };
        const x = await w.sell([
          { ...line, ...sold, categoryTaxRate: 0, categoryPriceIncludesTax: false },
        ]);
        await w.prisma.product.update({
          where: { id: x.p },
          data: { trackedCategoryId: category.id },
        });
        await w.repack(x, pack);
        await w.page(x, [qty]);
        expect([pack, await w.read(x)]).toEqual([pack, after]);
        expect((await w.boxLines(x)).map((l) => Number(l.categoryTaxRate))).toEqual([0, 0.15]);
        totals.push(await w.totalOf(x));
      }
      expect(new Set(totals).size).toBe(1);
      if (qty === 48 && line === BOX && !promos.length) expect(totals[0]).toBe(129);
    });

    it("a driver's list: the added box is in the old pack too", async () => {
      const category = await w.prisma.trackedCategory.create({ data: { ...w.T, name: "driver" } });
      const x = await w.sell();
      await w.prisma.product.update({
        where: { id: x.p },
        data: { trackedCategoryId: category.id },
      });
      await w.repack(x, null);
      await w.drive(x, { ids: false, qtys: [48] });
      expect(await w.read(x)).toEqual(["1+0/24 @60 STANDARD =60", "1+0/24 @60 STANDARD =60"]);
    });

    it.each([24, null])(
      "a driver adds at the list price beside 72.00 by hand, pack today %s",
      async (pack) => {
        const category = await w.prisma.trackedCategory.create({
          data: { ...w.T, name: `driver ${pack}` },
        });
        const x = await w.sell([{ ...BOX, ...DEAL, priceType: "MANUAL", unitPrice: 72 }]);
        await w.prisma.product.update({
          where: { id: x.p },
          data: { trackedCategoryId: category.id },
        });
        await w.repack(x, pack);
        await w.drive(x, { ids: false, qtys: [48] });
        expect(await w.read(x)).toEqual(["1+0/24 @72 MANUAL =72", "1+0/24 @60 STANDARD =60"]);
      },
    );
  });

  describe("a box of the old size beside singles bought since (2.50 each)", () => {
    const SINGLE = { qty: 1, boxes: null, pieces: null, unitsPerBox: null, unitPrice: 2.5 };
    const box = "3+0/24 @60 free 1 PROMO =120";
    const single = "1 @2.5 STANDARD =2.5";
    it.each([
      ["box first", [THREE, SINGLE], [box, single]],
      ["singles first", [SINGLE, THREE], [single, box]],
    ])("%s: each keeps its own, on the page and from the driver", async (_name, lines, after) => {
      w.state.promos = BUY2GET1;
      const x = await w.sell(lines);
      await w.repack(x, null, 2.5);
      await w.page(x);
      expect(await w.read(x)).toEqual(after);
      for (const reverse of [false, true]) {
        await w.drive(x, { ids: true, reverse });
        expect((await w.read(x)).sort()).toEqual([...after].sort());
        expect(await w.totalOf(x)).toBe(122.5);
      }
    });

    it("one of the two taken off: the other is untouched", async () => {
      const x = await w.sell([BOX, SINGLE]);
      await w.repack(x, null, 2.5);
      await w.page(x, [24, 0]);
      await settled(x, ["1+0/24 @60 STANDARD =60"], 60);
    });
  });

  describe("the invoice follows", () => {
    it.each(["DRAFT", "SENT"])(
      "%s: 60.00 (was 1,440.00), and Update from order has nothing to do",
      async (status) => {
        const x = await w.sell();
        await w.inTenant(() => w.invoices.createInvoiceFromOrder(x.id));
        await w.prisma.invoice.updateMany({
          where: { orderId: x.id },
          data: { status: status as any },
        });
        await w.repack(x, null);
        await w.page(x);
        const [inv, ...more] = await w.prisma.invoice.findMany({
          where: { orderId: x.id },
          include: { items: true },
        });
        expect(more).toEqual([]);
        expect([Number(inv.total), inv.items[0].boxes, Number(inv.items[0].unitPrice)]).toEqual([
          60, 1, 60,
        ]);
        const preview: any = await w.inTenant(() => w.fromOrder.preview(inv.id));
        expect([preview.newInvoiceTotal, preview.orderTotalAfter]).toEqual([60, 60]);
      },
    );
  });

  it("an order billed on two invoices keeps 60.00 on the box line's own", async () => {
    const x = await w.sell();
    const category = await w.prisma.trackedCategory.create({ data: { ...w.T, name: `c ${x.id}` } });
    await w.prisma.product.update({
      where: { id: x.other },
      data: { trackedCategoryId: category.id },
    });
    await w.cart(x);
    await w.inTenant(() => w.invoices.createInvoiceFromOrder(x.id));
    await w.repack(x, null);
    await w.page(x);
    const totals = await w.prisma.invoice.findMany({ where: { orderId: x.id } });
    expect(totals.map((i) => Number(i.total)).sort((a, b) => a - b)).toEqual([5, 60]);
  });

  it("two saves at once, and the cart: whoever lands last, the line is still boxes of 24", async () => {
    const x = await w.sell();
    await w.repack(x, null);
    const saves = await Promise.allSettled([w.page(x, [48]), w.page(x), w.cart(x)]);
    expect(saves.filter((s) => s.status === "fulfilled").length).toBeGreaterThan(1);
    expect(["1+0/24 @60 STANDARD =60", "2+0/24 @60 STANDARD =120"]).toContain((await w.read(x))[0]);
  });

  it("order discount and tax are taken on the kept 60.00", async () => {
    w.state.taxRate = "10";
    const x = await w.sell([BOX], { discountAmount: 6 });
    await w.page(x);
    const packKept = await w.totalOf(x);
    await w.repack(x, null);
    await w.page(x);
    expect(await w.totalOf(x)).toBe(packKept);
  });

  describe("stays as it was", () => {
    it.each<[string, StoredLine, number | null, number, string]>([
      ["pack kept", BOX, 24, 60, "1+0/24 @60 STANDARD =60"],
      [
        "pack kept, list price now 72.00: untouched, stays (W-3131)",
        BOX,
        24,
        72,
        "1+0/24 @60 STANDARD =60",
      ],
      ["a bare quantity", { qty: 1, unitPrice: 60 }, null, 60, "1 @60 STANDARD =60"],
    ])("%s", async (_name, line, pack, price, after) => {
      const x = await w.sell([line]);
      await w.repack(x, pack, price);
      await w.page(x);
      expect(await w.read(x)).toEqual([after]);
    });

    it("pack kept, list price now 72.00: a changed quantity re-prices (SA-507b)", async () => {
      const x = await w.sell();
      await w.repack(x, 24, 72);
      await w.page(x, [48]);
      expect(await w.read(x)).toEqual(["2+0/24 @72 STANDARD =144"]);
    });
  });

  // Both come from the true total and refuse the same on any order whose pack never moved.
  describe("two saves are refused on the true total, the same as with an unmoved pack", () => {
    it.each([24, null, 12])("pack today %s", async (pack) => {
      const x = await w.sell([{ ...BOX, qty: 72, boxes: 3 }], { discountAmount: 50, total: 130 });
      await w.repack(x, pack);
      await expect(w.page(x, [12])).rejects.toMatchObject({ status: 400 }); // 30.00 less 50.00
      expect(await w.read(x)).toEqual(["3+0/24 @60 STANDARD =180"]);

      const y = await w.sell();
      await w.repack(y, pack);
      await w.prisma.customer.update({ where: { id: w.customerId }, data: { creditLimit: 100 } });
      try {
        await expect(w.page(y, [48])).rejects.toMatchObject({ status: 409 }); // 120.00 over 100.00
        expect(await w.read(y)).toEqual(["1+0/24 @60 STANDARD =60"]);
        await w.page(y);
        expect(await w.totalOf(y)).toBe(60);
      } finally {
        await w.prisma.customer.update({
          where: { id: w.customerId },
          data: { creditLimit: null },
        });
      }
    });
  });

  describe("beside a Case line of the same product (W-2968)", () => {
    const CASE = { ...BOX, unitLabel: "Case", qty: 36, boxes: 3, unitsPerBox: 12, unitPrice: 30 };
    it.each<[string, StoredLine[], number | null]>([
      ["Case first, pack cleared", [CASE, BOX], null],
      ["box first, pack cleared", [BOX, CASE], null],
      ["Case first, 24 to 12 (the Case's own size)", [CASE, BOX], 12],
    ])("%s: both counts change in one save, then a plain save", async (_name, lines, pack) => {
      const x = await w.sell(lines);
      await w.prisma.productUnit.create({
        data: { ...w.T, productId: x.p, label: "Case", factorToBase: 12, price: 30 },
      });
      await w.repack(x, pack);
      const each = (ofCase: string, ofBox: string) =>
        lines.map((l) => (l === CASE ? ofCase : ofBox));
      await w.page(x);
      expect(await w.read(x)).toEqual(each("3+0/12 @30 STANDARD =90", "1+0/24 @60 STANDARD =60"));
      expect(await w.totalOf(x)).toBe(150);
      await w.page(x, [48, 48]);
      expect((await w.boxLines(x)).map((l) => l.unitLabel ?? "")).toEqual(each("Case", ""));
      await settled(x, each("4+0/12 @30 STANDARD =120", "2+0/24 @60 STANDARD =120"), 240);
    });
  });

  describe("packs typed as a plain count (W-3345)", () => {
    /** `qty` packs of 24 at 60.00, sold through the real create; then the pack or the price changes. */
    async function packs(qty: number, pack: number | null, price: number, old = false) {
      const x = await w.sell([]);
      await w.prisma.order.update({ where: { id: x.id }, data: { status: "CANCELLED" } });
      const sold = { customerId: w.customerId, items: [{ productId: x.p, qty }] };
      const o = await w.inTenant(() =>
        w.orders.create(sold as any, w.jwt, { skipAutoMerge: true } as any),
      );
      const y = { ...x, id: (o as any).id };
      expect(await off(y)).toBe(qty * 24);
      if (old)
        await w.prisma.orderItem.updateMany({
          where: { orderId: y.id },
          data: { packAtSale: null },
        });
      await w.repack(y, pack, price);
      return y;
    }
    const off = async (x: Sold) => OPENING - (await w.stockOf(x.p));
    const state = async (x: Sold) => {
      const [l] = await w.boxLines(x);
      return [Number(l.qty), l.packAtSale, await w.totalOf(x), await off(x)];
    };

    it.each<[string, [number, number | null, number, boolean?], (x: Sold) => unknown, unknown[]]>([
      [
        "6 raised to 7, pack and price now 12's",
        [6, 12, 30],
        (x) => w.page(x, [7]),
        [7, 12, 210, 84],
      ],
      [
        "10 raised to 11 by the office (was 252)",
        [10, 12, 60],
        async (x) => w.office(x, [{ id: (await w.boxLines(x))[0].id, qty: 11 }]),
        [11, 24, 660, 264],
      ],
      ["10, a save that changes nothing", [10, 12, 60], (x) => w.page(x), [10, 24, 600, 240]],
      ["10 cut to 7 (put back 36)", [10, 12, 60], (x) => w.page(x, [7]), [7, 24, 420, 168]],
      [
        "10 cut to 7, pack removed (put back 3)",
        [10, null, 60],
        (x) => w.page(x, [7]),
        [7, 24, 420, 168],
      ],
      ["cancelled (put back 120)", [10, 12, 60], (x) => w.cancel(x), [10, 24, 600, 0]],
      [
        "old line cut to 7: as before",
        [10, 12, 60, true],
        (x) => w.page(x, [7]),
        [7, null, 420, 204],
      ],
      [
        "2 of today's packs added at the door: as before",
        [6, 12, 60],
        (x) => w.atStop(x, { qty: 2 }),
        [8, null, 480, 168],
      ],
    ])("%s", async (_name, [qty, pack, price, old], door, want) => {
      const x = await packs(qty, pack, price, old);
      await door(x);
      if (want[3] === 0) expect(await off(x)).toBe(0);
      else expect(await state(x)).toEqual(want);
    });
  });

  describe("tax by the piece, 0.10 each (W-3068)", () => {
    /** `qty` of a product at `pack`, sold through the real create; the pack is `later` before it is delivered, which bills it. */
    async function billed(qty: number, pack: number | null, later: number | null, part = 0) {
      const perPiece = { taxType: "EXCISE_PER_UNIT", rate: 0.1, invoiceTreatment: "LINE_TAX" };
      const x = await w.sell([]);
      const category = await w.prisma.trackedCategory.create({
        data: { ...w.T, name: `per piece ${x.id}`, ...perPiece } as any,
      });
      await w.prisma.order.update({ where: { id: x.id }, data: { status: "CANCELLED" } });
      await w.prisma.product.update({
        where: { id: x.p },
        data: { unitsPerBox: pack, pricePerUnit: 5, trackedCategoryId: category.id },
      });
      const sold = { customerId: w.customerId, items: [{ productId: x.p, qty }] };
      const o: any = await w.inTenant(() =>
        w.orders.create(sold as any, w.jwt, { skipAutoMerge: true } as any),
      );
      const y = { ...x, id: o.id };
      await w.repack(y, later, 5);
      await w.page(y);
      if (part) {
        const items = [{ orderItemId: (await w.boxLines(y))[0].id, qty: part }];
        await w.inTenant(() => w.invoices.createPartialFromOrder(y.id, { items } as any));
      }
      await w.deliver(y);
      const where = { orderId: y.id };
      const orderBy = { createdAt: "asc" } as const;
      const bill = () =>
        w.prisma.invoice.findFirstOrThrow({ where, orderBy, include: { items: true } });
      const { id, items } = await bill();
      const { productId, description, orderItemId } = items[0];
      const line = { productId, description, orderItemId, qty, unitPrice: 5 };
      return {
        id,
        order: y,
        orderItemId,
        row: async () => (await bill()).items[0],
        total: async () => Number((await bill()).total),
        /** The bill saved as it stands. */
        save: async () => {
          const it = (await bill()).items[0];
          const now = { id: it.id, qty: Number(it.qty), unitPrice: Number(it.unitPrice) };
          const items = [{ ...line, ...now, unitsPerBox: it.unitsPerBox ?? undefined }];
          await w.inTenant(() => w.invoices.update(id, { items } as any, w.jwt));
        },
        send: () => w.prisma.invoice.update({ where: { id }, data: { status: "SENT" } }),
        price: async (newUnitPrice: number) => {
          const itemId = (await bill()).items[0].id; // an order save writes the bill's rows again
          const dto = { items: [{ itemId, newUnitPrice }], scope: "SINGLE" };
          return w.inTenant(() => w.invoices.applyPriceAdjustment(id, dto));
        },
        edit: async (over: object) => {
          const items = [{ ...line, id: (await bill()).items[0].id, ...over }];
          return w.inTenant(() => w.invoices.update(id, { items }, w.jwt));
        },
        office: (count: number) => w.office(y, [{ id: orderItemId, qty: count }]),
        /** The tax on the bill, the tax on the order, and what the sale holds off the shelf. */
        read: async () => [
          Number((await bill()).items[0].categoryTaxAmount),
          Number((await w.boxLines(y))[0].categoryTaxAmount),
          OPENING - (await w.stockOf(y.p)),
        ],
      };
    }

    it("10 singles stay 1.00 after a pack of 24 is set (was 24.00)", async () => {
      const b = await billed(10, null, 24);
      const steps = [() => b.edit({ unitPrice: 7 }), () => b.price(6), b.send, () => b.price(8)];
      for (const step of [async () => undefined, ...steps]) {
        await step();
        expect((await b.read()).slice(0, 2)).toEqual([1, 1]);
      }
    });

    it("10 packs of 24 delivered, the bill typed at 7 of 12: the tax follows, the goods stay out", async () => {
      const b = await billed(10, 24, 12);
      expect(await b.read()).toEqual([24, 24, 240]);
      await b.edit({ qty: 7, unitsPerBox: 12 });
      expect(await b.read()).toEqual([8.4, 8.4, 240]);
      await b.price(6);
      await expect(b.edit({ qty: 6, unitPrice: 6, unitsPerBox: 24 })).rejects.toThrow(/disagrees/);
      expect(await b.read()).toEqual([8.4, 8.4, 240]);
      await b.office(9);
      expect((await b.read()).slice(1)).toEqual([10.8, 240]);
    });

    /** `step` while the order's half of a bill save fails: `inside` the bill's transaction, or after it. */
    async function dying(inside: boolean, step: () => Promise<unknown>) {
      const invoices = w.invoices as any;
      const real = invoices.recomputeOrderFromInvoices.bind(invoices);
      invoices.recomputeOrderFromInvoices = async (orderId: string, tx?: any, actor?: string) => {
        if (!!tx === inside) throw new Error("stopped");
        return real(orderId, tx, actor);
      };
      try {
        await expect(step()).rejects.toThrow("stopped");
      } finally {
        delete invoices.recomputeOrderFromInvoices;
      }
    }
    const sevenOf = (unitsPerBox: number) => ({ qty: 7, unitsPerBox });

    it.each([12, 24, 48, null].flatMap((now) => [true, false].map((dies) => ({ now, dies }))))(
      "pack now $now, the bill typed at 7 of 12 (save dies: $dies), the office makes it 11",
      async ({ now, dies }) => {
        const b = await billed(10, 24, now);
        const typed = () => b.edit(sevenOf(12));
        await (dies ? dying(false, typed) : typed());
        for (const step of [() => b.office(11), b.save, b.save]) {
          await step();
          expect([...(await b.read()), await b.total()]).toEqual([13.2, 13.2, 252, 68.2]);
        }
      },
    );

    it("the same, with the pack set to 36 in between", async () => {
      const b = await billed(10, 24, 12);
      await b.edit(sevenOf(12));
      await w.repack(b.order, 36, 5);
      await b.office(11);
      expect(await b.read()).toEqual([13.2, 13.2, 252]);
    });

    it("the order's half fails inside the bill's save: nothing is saved", async () => {
      const b = await billed(10, 24, 12);
      await dying(true, () => b.edit(sevenOf(12)));
      expect([...(await b.read()), await b.total()]).toEqual([24, 24, 240, 74]);
    });

    it("part billed 7, typed at 6 of 12, the other bill void, raised to 10, dies, office 11", async () => {
      const b = await billed(10, 24, 12, 7);
      await b.edit({ qty: 6, unitsPerBox: 12 });
      const other = { orderId: b.order.id, id: { not: b.id } };
      const { id } = await w.prisma.invoice.findFirstOrThrow({ where: other });
      await w.inTenant(() => w.invoices.voidInvoice(id, w.jwt as any));
      await dying(false, () => b.edit({ qty: 10, unitsPerBox: 12 }));
      await b.office(11);
      expect(await b.read()).toEqual([13.2, 13.2, 252]);
    });

    // Expected fault of today: a bill's save writes its size on the order line, also after the goods left at another one, and
    // the order's save writes the bill only after its own commit. Right is 264 and 26.40, the line at 24, then 288 and 28.80. It
    // ends with step 3 of the stock design (line, stock and bill in one transaction). Nothing on record acts as on master.
    it.each([
      ["on record", 24, [26.4, 26.4, 264], [14.4, 14.4, 276]],
      ["as on master", null, [13.2, 13.2, 252], [14.4, 14.4, 264]],
    ] as const)(
      "EXPECTED FAULT, size %s: a bill typed at 7 of 12 while the office makes it 11, then 12",
      async (_name, packAtSale, raced, next) => {
        const b = await billed(10, 24, 12);
        const where = { id: b.orderItemId! };
        await w.prisma.orderItem.update({ where, data: { packAtSale } });
        if (!packAtSale)
          // master bills it at today's size
          await w.prisma.invoiceItem.updateMany({
            where: { invoiceId: b.id },
            data: { unitsPerBox: 12 },
          });
        const orders = w.orders as any;
        const real = orders.reconcileOrderAfterEdit.bind(orders);
        orders.reconcileOrderAfterEdit = async (...args: unknown[]) => {
          delete orders.reconcileOrderAfterEdit;
          await dying(false, () => b.edit(sevenOf(12))); // the bill's own commit lands here
          return real(...args);
        };
        await b.office(11);
        await w.inTenant(() => w.invoices.recomputeOrderFromInvoices(b.order.id)); // the bill save's second half
        expect(await b.read()).toEqual(raced);
        const line = await w.prisma.orderItem.findUniqueOrThrow({ where });
        expect(line.unitsPerBox).toBe(12);
        await b.office(12);
        expect(await b.read()).toEqual(next);
      },
    );

    it("the bill typed at 7 of 48, then the office makes it 11", async () => {
      const b = await billed(10, 24, 12);
      await b.edit(sevenOf(48));
      expect(await b.read()).toEqual([33.6, 33.6, 336]);
      await b.office(11);
      expect(await b.read()).toEqual([52.8, 52.8, 384]);
    });

    it.each([
      [12, "on the bill", 58.8],
      [12, "for many bills", 58.8],
      [48, "on the bill", 58.8],
      [48, "for many bills", 58.8],
    ] as const)(
      "the order page sends 7 boxes of %s, then a new price %s",
      async (now, door, total) => {
        const b = await billed(10, 24, now);
        await w.office(b.order, [{ id: b.orderItemId, qty: 7 * now, boxes: 7, pieces: 0 }]);
        const { boxes, pieces, qty, unitsPerBox } = await b.row();
        const split = { boxes, pieces, qty: Number(qty), unitsPerBox };
        await (door === "on the bill" ? b.edit({ ...split, unitPrice: 6 }) : b.price(6));
        expect(await b.total()).toBe(total);
      },
    );
  });

  /** `led` = the switch that lets an admin correct a finished order (`invoice_edit_moves_stock`). */
  describe.each([false, true])("read at the size it was sold in (W-3407), switch %s", (led) => {
    beforeAll(() => {
      w.orders.featureConfig = { getEffectiveMode: async () => (led ? "on" : "off") };
    });
    afterAll(() => {
      delete w.orders.featureConfig;
    });
    const admin: any = () => ({ ...w.jwt, role: "TENANT_ADMIN" });
    type Do = (x: Sold) => Promise<unknown>;

    /** 10 sold through the real create of a product at `pack`, taxed 0.10 a piece; `old` = nothing on record. */
    async function sale(pack: number | null, price: number, old = false) {
      const x = await w.sell([]);
      const perPiece = { taxType: "EXCISE_PER_UNIT", rate: 0.1, invoiceTreatment: "LINE_TAX" };
      const { id: trackedCategoryId } = await w.prisma.trackedCategory.create({
        data: { ...w.T, name: `tax ${x.id}`, ...perPiece } as any,
      });
      await w.prisma.order.update({ where: { id: x.id }, data: { status: "CANCELLED" } });
      await w.prisma.product.update({
        where: { id: x.p },
        data: { unitsPerBox: pack, pricePerUnit: price, trackedCategoryId },
      });
      const dto = { customerId: w.customerId, items: [{ productId: x.p, qty: 10 }] };
      const o: any = await w.inTenant(() =>
        w.orders.create(dto as any, w.jwt, { skipAutoMerge: true } as any),
      );
      const where = { orderId: o.id };
      if (old) await w.prisma.orderItem.updateMany({ where, data: { packAtSale: null } });
      return { ...x, id: o.id as string };
    }
    const size =
      (to: number | null): Do =>
      (x) =>
        w.prisma.product.update({ where: { id: x.p }, data: { unitsPerBox: to } });
    /** The page's opt-in on a changed quantity, where the server's own read says an admin may correct the line. */
    const optIn = async (x: Sold, qty: number) => {
      const include = { lineItems: { where: { status: { not: "CANCELLED" as const } } } };
      const o: any = await w.prisma.order.findUniqueOrThrow({ where: { id: x.id }, include });
      await w.inTenant(() => attachLineEditModes(w.orders as any, o, admin()));
      const [l] = o.lineItems;
      return l.lineEditMode === "CORRECT" && Number(l.qty) !== qty
        ? { correctDelivered: true as const }
        : {};
    };
    /** `n` typed on the order page, as `buildItemUpdates` sends it; `at` = the size a page opened earlier still shows. */
    const page =
      (n: number, o: { at?: number; loose?: number } = {}): Do =>
      async (x) => {
        const [l] = await w.boxLines(x);
        const p = await w.prisma.product.findUniqueOrThrow({ where: { id: x.p } });
        const today = Number(p.unitsPerBox) > 1 ? Number(l.packAtSale ?? p.unitsPerBox) : 0;
        const upb = o.at ?? Number(l.unitsPerBox ?? today);
        const loose = o.loose ?? 0;
        const typed = upb > 1 ? { qty: n * upb + loose, boxes: n, pieces: loose } : { qty: n };
        return w.office(x, [{ id: l.id, ...typed, ...(await optIn(x, typed.qty)) }], admin());
      };
    const field =
      (over: object): Do =>
      async (x) =>
        w.office(x, [{ id: (await w.boxLines(x))[0].id, ...over }], admin());
    const deliver: Do = (x) => w.deliver(x);
    /** The bill saved as it stands. */
    const bill: Do = async (x) => {
      const { id, items } = await w.prisma.invoice.findFirstOrThrow({
        where: { orderId: x.id },
        include: { items: true },
      });
      const rows = items.map((t) => ({
        ...{ id: t.id, productId: t.productId, orderItemId: t.orderItemId },
        ...{ description: t.description, qty: Number(t.qty), unitPrice: Number(t.unitPrice) },
        ...{ boxes: t.boxes ?? undefined, pieces: t.pieces ?? undefined },
        unitsPerBox: t.unitsPerBox && t.unitsPerBox > 1 ? t.unitsPerBox : undefined,
      }));
      await w.inTenant(() => w.invoices.update(id, { items: rows } as any, admin()));
    };
    const off = async (x: Sold) => OPENING - (await w.stockOf(x.p));
    /** "off the shelf | the line | its money | its tax" and, once billed, the bill's money and tax. */
    const look = async (x: Sold) => {
      const [l] = await w.boxLines(x);
      const rows = await w.prisma.invoiceItem.findMany({ where: { invoice: { orderId: x.id } } });
      const sum = (k: "subtotal" | "categoryTaxAmount") =>
        Math.round(rows.reduce((n, r) => n + Number(r[k] ?? 0), 0) * 100) / 100;
      const shape =
        l.boxes == null ? `${Number(l.qty)}` : `${l.boxes}+${l.pieces}/${l.unitsPerBox}`;
      const billed = rows.length ? ` | bill ${sum("subtotal")} ${sum("categoryTaxAmount")}` : "";
      const tax = Number(l.categoryTaxAmount ?? 0);
      return `${await off(x)} | ${shape} | ${Number(l.subtotal)} ${tax}${billed}`;
    };
    /** Every step's outcome: what `look` says after it, with "409: " in front when it was refused. */
    async function walk(x: Sold, steps: Do[]) {
      const seen: string[] = [];
      for (const step of steps) {
        const code = await step(x).then(
          () => "",
          (e) => `${e?.getStatus?.() ?? e}: `,
        );
        seen.push(code + (await look(x)));
      }
      return seen;
    }
    const is = (n: number, shape: string, money: number, tax: number, billed = true) =>
      `${n} | ${shape} | ${money} ${tax}${billed ? ` | bill ${money} ${tax}` : ""}`;

    const eleven = is(264, "11+0/24", 660, 26.4);
    const seven = is(168, "7+0/24", 420, 16.8);
    const open = (s: string) => s.split(" | bill")[0];
    it.each<[string, Do[], string[]]>([
      ["11 on a finished order", [deliver, size(12), page(11), bill, bill], Array(3).fill(eleven)],
      [
        "11 from a page that shows 12",
        [deliver, size(12), page(11, { at: 12 }), bill, bill],
        Array(3).fill(eleven),
      ],
      ["7, then delivered", [size(12), page(7), deliver], [open(seven), seven]],
      [
        "7 from a page that shows 12",
        [size(12), page(7, { at: 12 }), deliver],
        [open(seven), seven],
      ],
      ["now 48: 7, 11", [size(48), page(7), page(11)], [open(seven), open(eleven)]],
      [
        "size gone: 7, 11",
        [size(null), page(7), page(11)],
        [is(168, "7", 420, 16.8, false), is(264, "11", 660, 26.4, false)],
      ],
      [
        "size gone while the page was open: 7 boxes, 168 pieces",
        [size(null), page(7, { at: 24 })],
        [open(seven)],
      ],
      [
        "an old page sends 10 again",
        [size(12), page(10, { at: 12 })],
        [is(240, "10+0/24", 600, 24, false)],
      ],
      ["a note", [size(12), field({ notes: "ring" })], [is(240, "10", 600, 24, false)]],
      [
        "a price",
        [size(12), field({ unitPrice: 50, overrideReason: "deal" })],
        [is(240, "10", 500, 24, false)],
      ],
      [
        "30 single pieces picked",
        [size(12), field({ qty: 30, boxes: 0, pieces: 30 })],
        [is(30, "1+6/24", 75, 3, false)],
      ],
      ["7 and 3 loose", [size(12), page(7, { loose: 3 })], [is(171, "7+3/24", 427.5, 17.1, false)]],
    ])("10 boxes of 24, %s", async (_name, steps, want) => {
      const x = await sale(24, 60);
      expect((await walk(x, steps)).slice(-want.length)).toEqual(want);
    });

    it("10 boxes of 24, a finished order, size gone: 11 counts boxes of 24", async () => {
      const [, , last] = await walk(await sale(24, 60), [deliver, size(null), page(11)]);
      expect(last).toBe(is(264, "11", 660, 26.4));
    });

    const s7 = is(7, "7", 350, 0.7);
    it.each<[string, Do[], string[]]>([
      ["7, delivered, billed twice", [page(7), deliver, bill, bill], [open(s7), s7, s7, s7]],
      ["7 from a page that shows 10", [page(7, { at: 10 }), deliver, bill], [open(s7), s7, s7]],
      [
        "7 twice, 10, 12",
        [page(7), page(7), page(10), page(12)],
        [open(s7), open(s7), is(10, "10", 500, 1, false), is(12, "12", 600, 1.2, false)],
      ],
      [
        "a finished order: 7, 5, 12",
        [deliver, page(7, { at: 10 }), page(5, { at: 10 }), page(12, { at: 10 })],
        [
          led ? s7 : is(10, "7", 350, 0.7),
          led ? is(5, "5", 250, 0.5) : is(10, "5", 250, 0.5),
          is(12, "12", 600, 1.2),
        ],
      ],
      [
        "a note, a price, the bill",
        [field({ notes: "ring" }), field({ unitPrice: 40, overrideReason: "deal" }), deliver, bill],
        [
          is(10, "10", 500, 1, false),
          is(10, "10", 400, 1, false),
          is(10, "10", 400, 1),
          is(10, "10", 400, 1),
        ],
      ],
      [
        "7 boxes and 3 loose from an old page",
        [page(7, { at: 10, loose: 3 })],
        [is(73, "7+3/10", 365, 7.3, false)],
      ],
      ["the size gone again: 7", [size(null), page(7)], [open(s7)]],
      ["the driver closes with 7", [(x) => w.drive(x, { ids: true, qtys: [7] })], [open(s7)]],
      ["the customer makes it 7", [(x) => w.page(x, [7])], [open(s7)]],
      // one box of 10 more: the joined line's size is unknown from here, as on master (the ruling's own limit)
      ["one more at the stop", [(x) => w.atStop(x, { qty: 1 })], [is(20, "11", 550, 11, false)]],
      [
        "one more from the cart: a line of its own, 10 pieces",
        [(x) => w.cart(x, [{ productId: x.p, qty: 1 }])],
        [is(20, "10", 500, 1, false)],
      ],
    ])("10 singles, size 10 set after, %s", async (_name, steps, want) => {
      const x = await sale(null, 50);
      expect((await walk(x, [size(10), ...steps])).slice(-want.length)).toEqual(want);
    });

    it("10 singles, size 10 set after: cancelled and reopened, the shelf counts singles", async () => {
      const x = await sale(null, 50);
      await size(10)(x);
      await w.cancel(x);
      expect(await off(x)).toBe(0);
      await w.inTenant(() => w.orders.reopenOrder(x.id, admin()));
      expect(await look(x)).toBe(is(10, "10", 500, 1, false));
    });

    it.each<[string, number | null, number]>([
      ["boxes of 24", 24, 60],
      ["singles", null, 50],
    ])("nothing on record, %s: counted in today's box as before", async (_name, pack, price) => {
      const x = await sale(pack, price, true);
      await size(12)(x);
      const [after] = await walk(x, [page(7)]);
      expect(after).toBe(is((pack ?? 1) * 10 + 7 * 12 - 120, "7+0/12", price * 7, 8.4, false));
    });

    describe("a product's first box size", () => {
      const products = () =>
        Object.assign(Object.create(ProductsService.prototype), {
          prisma: w.prisma,
          featureConfig: { getEffectiveMode: async () => "off" },
          systemConfig: { get: async () => null, getAll: async () => ({}) },
          gateway: { emitProductUpdated: () => undefined },
          entitlements: { hasFlag: async () => true },
          authority: { can: async () => true },
          addonService: { hasAddon: async () => false },
          featureOverrides: { get: async () => null },
          storage: { presignedUrls: async () => [] },
          logger: new Logger("products"),
        });
      /** The product page's save: the size, and what the stock number meant. */
      const first =
        (unitsPerBox: number, packReading?: "box" | "piece"): Do =>
        (x) =>
          w.inTenant(() =>
            products().update(
              x.p,
              { unitsPerBox, ...(packReading ? { packReading } : {}) } as any,
              {
                packPrecondition: "internal",
                viewer: admin(),
              },
            ),
          );
      const imported: Do = (x) =>
        w.inTenant(() =>
          new (VariantResolutionService as any)(w.prisma, products(), {}).completeSetup(x.p, {
            unitsPerBox: 10,
          }),
        );
      const column = async (x: Sold) => (await w.boxLines(x)).map((l) => l.packAtSale);
      const stock = async (x: Sold, n: number) =>
        w.prisma.product.update({ where: { id: x.p }, data: { currentStock: n } });

      it.each<[string, Do, number | null, string, number]>([
        ["Pieces", first(10, "piece"), 1, "7", 4993],
        ["Boxes", first(10, "box"), 10, "7+0/10", 49_930],
        ["the import's setup, as on master", imported, null, "7+0/10", 5020],
      ])("%s: the line's size, then 7 typed", async (_name, answer, want, shape, left) => {
        const x = await sale(null, 50);
        await answer(x);
        expect(await column(x)).toEqual([want]);
        await page(7)(x);
        const [l] = await w.boxLines(x);
        expect([
          l.boxes == null ? `${Number(l.qty)}` : `${l.boxes}+${l.pieces}/${l.unitsPerBox}`,
        ]).toEqual([shape]);
        expect([Number(l.subtotal), await w.stockOf(x.p)]).toEqual([350, left]);
      });

      it("nothing on the shelf, so nobody is asked: not on record", async () => {
        const x = await sale(null, 50);
        await stock(x, 0);
        await first(10)(x);
        expect(await column(x)).toEqual([null]);
      });

      it("Boxes, then the size becomes 12: 7 boxes stay 70 pieces", async () => {
        const x = await sale(null, 50);
        await first(10, "box")(x);
        await size(12)(x);
        await page(7)(x);
        expect(await w.stockOf(x.p)).toBe(49_930);
      });

      /** Both start while the product's row is held, `one` before `two`; the row is then let go. */
      async function together(x: Sold, one: Do, two: Do) {
        const waiting = async () => {
          const { rows } = await w.pool.query(
            `SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`,
          );
          return Number(rows[0].n);
        };
        const until = async (n: number) => {
          for (let i = 0; (await waiting()) < n; i++) {
            if (i > 100) throw new Error(`only ${await waiting()} of ${n} waits on a lock`);
            await new Promise((r) => setTimeout(r, 50));
          }
        };
        const held = await w.pool.connect();
        let runs: Promise<unknown>[] = [];
        try {
          await held.query("BEGIN");
          await held.query(`SELECT id FROM "Product" WHERE id = $1 FOR UPDATE`, [x.p]);
          const caught = (p: Promise<unknown>) =>
            p.then(
              () => "saved",
              (e) => `${e?.message ?? e}`,
            );
          runs = [caught(one(x))];
          await until(1);
          runs.push(caught(two(x)));
          await until(2);
        } finally {
          await held.query("ROLLBACK");
          held.release();
        }
        return Promise.all(runs);
      }

      it.each([true, false])(
        "Boxes beside an order save, two lines (Boxes first: %s)",
        async (boxes) => {
          const x = await sale(null, 50);
          const [l] = await w.boxLines(x);
          const { id: _id, ...copy } = l;
          await w.prisma.orderItem.createManyAndReturn({ data: [{ ...copy, position: 9 }] as any });
          await stock(x, OPENING - 20);
          const save: Do = () => w.office(x, [{ id: l.id, qty: 7 }], admin());
          const answer = first(10, "box");
          const ran = await together(x, boxes ? answer : save, boxes ? save : answer);
          expect(ran).toEqual(["saved", "saved"]);
          expect(await column(x)).toEqual([10, 10]);
          expect(await w.stockOf(x.p)).toBe((OPENING - 17) * 10);
        },
      );

      const added: Do = (x) => w.office(x, [{ productId: x.p, qty: 10 }], admin());
      const created: Do = (x) =>
        w.inTenant(() =>
          w.orders.create(
            { customerId: w.customerId, items: [{ productId: x.p, qty: 10 }] } as any,
            w.jwt,
            { skipAutoMerge: true } as any,
          ),
        );
      const standing: Do = async (x) => {
        const items = { create: [{ ...w.T, productId: x.p, qty: 10 }] };
        const data = { ...w.T, customerId: w.customerId, name: x.id, daysOfWeek: [1], items };
        const roles = { createdByRole: "OPERATOR", itemsEditedByRole: "OPERATOR" };
        const t = await w.prisma.orderTemplate.create({ data: { ...data, ...roles } as any });
        const run = new (OrderTemplatesService as any)(
          ...[
            w.prisma,
            w.orders.tenantCtx,
            w.orders,
            { checkAuthorized: async () => ({ blocked: [] }) },
          ],
          ...[{ sendToCustomer: async () => undefined }, { get: async () => "0" }],
          {
            assertLinesSellable: async () => undefined,
            checkLinesSellable: async () => ({ outcome: "ALLOW", reasons: [] }),
          },
          ...[{ read: async () => ({ allowOversell: true }) }, {}],
        );
        return w.inTenant(() => run.generateOrderForUser(t.id, w.jwt));
      };

      it.each([
        ["a new order", created],
        ["a line added", added],
        ["a standing order", standing],
      ])(
        "lands while %s is written: 10 boxes of today's size, not on record",
        async (_name, door) => {
          const x = await w.sell([]);
          await w.prisma.product.update({ where: { id: x.p }, data: { unitsPerBox: null } });
          if (door !== added) await w.cancel(x);
          // the door has read the product and waits for its stock lock; the size lands first
          const held = await w.pool.connect();
          await held.query("BEGIN");
          await held.query(`UPDATE "Product" SET "unitsPerBox" = 10 WHERE id = $1`, [x.p]);
          const run = door(x).then(
            () => "saved",
            (e) => `${e?.message ?? e}`,
          );
          for (let i = 0; i < 100; i++) {
            const { rows } = await w.pool.query(
              `SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`,
            );
            if (rows[0].n > 0) break;
            await new Promise((r) => setTimeout(r, 50));
          }
          await held.query("COMMIT");
          held.release();
          expect(await run).toBe("saved");
          const lines = await w.prisma.orderItem.findMany({
            where: { productId: x.p, status: { not: "CANCELLED" } },
          });
          expect(lines.map((l) => [Number(l.qty), l.packAtSale])).toEqual([[10, null]]);
          expect(await off(x)).toBe(100);
        },
      );
    });
  });
});
