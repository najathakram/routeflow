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
  const state = { promos: [] as any[], taxRate: null as string | null };
  let seq = 0;

  const anyMethod: any = new Proxy(
    {},
    { get: (_t, p) => (p === "then" || typeof p === "symbol" ? undefined : jest.fn()) },
  );
  const config = {
    get: async (key: string) => (/tax/i.test(key) ? state.taxRate : null),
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
  const cart = (x: Sold, items: any[] = [{ productId: x.other, qty: 1 }]) =>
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
      ),
    );
  /** The driver app's full list: with line ids it is a line-by-line edit, without them it rewrites the list. */
  const drive = async (x: Sold, o: { ids: boolean; qtys?: number[]; reverse?: boolean }) => {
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
    sell,
    repack,
    linesOf,
    boxLines,
    page,
    cart,
    drive,
    cancel,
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
      ["3 boxes to 2: none free", THREE, 48, "2+0/24 @60 PROMO =120", 120],
      [
        "2 boxes to 3: the first free box",
        { ...BOX, qty: 48, boxes: 2 },
        72,
        "3+0/24 @60 free 1 STANDARD =120",
        120,
      ],
    ])("free goods are worked out again: %s", async (_name, line, qty, after, total) => {
      w.state.promos = BUY2GET1;
      const x = await w.sell([line]);
      await w.repack(x, null);
      await w.page(x, [qty]);
      await settled(x, [after], total);
    });

    it("an agreed or promotion price earns no free goods on top", async () => {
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

    it("the cart adds the SAME product: still refused, nothing written (part B)", async () => {
      const x = await w.sell();
      await w.repack(x, null);
      await expect(w.cart(x, [{ productId: x.p, qty: 1 }])).rejects.toMatchObject({
        response: { code: "MERGE_PACK_MISMATCH" },
      });
      expect(await w.read(x)).toEqual(["1+0/24 @60 STANDARD =60"]);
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
      ["pack kept, list price now 72.00 (SA-507b)", BOX, 24, 72, "1+0/24 @72 STANDARD =72"],
      ["a bare quantity", { qty: 1, unitPrice: 60 }, null, 60, "1 @60 STANDARD =60"],
    ])("%s", async (_name, line, pack, price, after) => {
      const x = await w.sell([line]);
      await w.repack(x, pack, price);
      await w.page(x);
      expect(await w.read(x)).toEqual([after]);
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
});
