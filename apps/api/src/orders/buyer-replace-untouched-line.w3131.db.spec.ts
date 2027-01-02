/**
 * W-3131 (money), real Postgres through OrdersService.updateOrderItems: a line the CUSTOMER did not touch (same
 * product, same quantity) never gets dearer because prices, tiers, a removed own price or deals changed; it still
 * gets cheaper. It can lose what the customer's own change to another line of the product stopped earning.
 * SAFETY: one throwaway `qa-w3131-*` tenant (`assertTestTenant` in `buildOrderStockWorld`), wiped in `afterAll`.
 */
jest.mock("../invoices/invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({ getOrGenerate: jest.fn() })),
}));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));

import { Logger } from "@nestjs/common";
import { describeDb } from "../common/testing/db-spec";
import { askEditTotal } from "./order-edit-total";
import { planPromos, priceReplacedLine } from "./buyer-replace-keep";
import { NumberingService } from "../import/numbering.service";
import { PromotionsService } from "../promotions/promotions.service";
import { buildOrderStockWorld } from "../inventory/testing/order-stock-world";
import { InvoicesService } from "../invoices/invoices.service";
import { UpdateFromOrderService } from "../invoices/update-from-order";

type Line = Record<string, any>;
const BOX = 12; // pieces a box; 12.00 a box
const deal = (type: string, value: number, minQty: number | null) => [
  { id: type, type, value, minQty, scope: "ALL", category: null, productIds: [] },
];
const BUY2GET1 = deal("BUY_N_GET_M", 1, 2);
const PERCENT = deal("PERCENT", 25, null);
const FROM4 = deal("QTY_BREAK", 25, 48);
/** `boxes` boxes as stored; `over` = what differs from a plain 12.00 line. */
const boxes = (n: number, over: Line = {}): Line => ({
  qty: n * BOX,
  boxes: n,
  pieces: 0,
  unitsPerBox: BOX,
  unitPrice: 12,
  priceType: "STANDARD",
  ...over,
});
const PROMO = { priceType: "PROMO" };
const STAFF = {
  unitPrice: 8,
  priceType: "DISCOUNTED",
  originalPrice: 12,
  overrideReason: "damaged cartons",
  overriddenBy: "staff",
};

describeDb("W-3131: an untouched line never gets dearer through the customer's own save", () => {
  let w: Awaited<ReturnType<typeof buildOrderStockWorld>>;
  let T: { tenantId: string };
  let buyer: any;
  let invoices: any;
  const state = { promos: [] as any[], ended: [] as any[], taxRate: null as string | null };
  let seq = 0;

  beforeAll(async () => {
    Logger.overrideLogger(false);
    w = await buildOrderStockWorld("w3131", "buyer-replace-untouched-line.w3131.db.spec.ts");
    T = { tenantId: w.tenantId };
    buyer = { ...w.jwt, role: "CUSTOMER" };
    const anyMethod: any = new Proxy(
      {},
      { get: (_t, p) => (p === "then" || typeof p === "symbol" ? undefined : jest.fn()) },
    );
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
      ledger: anyMethod,
      gateway: anyMethod,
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
      logger: new Logger("w3131"),
    });
    Object.assign(w.orders, {
      invoicesService: invoices,
      fromOrder: new UpdateFromOrderService(w.prisma as any, invoices),
      systemConfig: config,
      promotionsService: {
        activeForCatalog: async () => state.promos,
        // and the real ones in the database
        everRan: async (ids: string[]) => [
          ...state.promos,
          ...state.ended,
          ...(await new PromotionsService(w.prisma as any, {} as any).everRan(ids)),
        ],
      },
      oversellReader: { read: async () => ({ allowOversell: true }) },
    });
  }, 120_000);
  afterAll(async () => w?.cleanup(), 120_000);
  beforeEach(async () => {
    state.promos = [];
    state.ended = [];
    state.taxRate = null;
    await w.prisma.promotion.deleteMany({ where: T });
    await w.prisma.customer.update({
      where: { id: w.customerId },
      data: { pricingTier: 1, creditLimit: null },
    });
  });

  /** A waiting order: `lines` of one product (12.00 a box), then one box of another at 5.00. */
  async function sell(lines: Line[], order: Line = {}) {
    const p = await w.product(`a${++seq}`, 100_000);
    const other = await w.product(`b${++seq}`, 100_000);
    await w.prisma.product.update({
      where: { id: p },
      data: { unitsPerBox: BOX, pricePerUnit: 12 },
    });
    const rows = [
      ...lines.map((l) => ({ ...l, productId: p })),
      { qty: 1, unitPrice: 5, priceType: "STANDARD", productId: other },
    ].map((l: Line, i) => ({
      subtotal:
        Math.round(
          l.unitPrice * (l.boxes == null ? l.qty : l.boxes - (l.promoFreeUnits ?? 0)) * 100,
        ) / 100,
      position: i,
      createdAt: new Date(Date.now() - (lines.length + 1 - i) * 60_000),
      ...l,
      ...T,
    }));
    const subtotal = rows.reduce((n, r) => n + r.subtotal, 0);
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
    return { id: o.id, p, other };
  }
  type Sold = Awaited<ReturnType<typeof sell>>;

  const linesOf = (x: Sold) =>
    w.prisma.orderItem.findMany({
      where: { orderId: x.id, status: { not: "CANCELLED" } },
      orderBy: [{ position: "asc" }, { id: "asc" }],
    });
  /** "boxes @price free type =money" of each line of the first product. */
  const read = async (x: Sold) =>
    (await linesOf(x))
      .filter((l) => l.productId === x.p)
      .map(
        (l) =>
          `${l.boxes} @${Number(l.unitPrice)}${l.promoFreeUnits ? ` free ${l.promoFreeUnits}` : ""}` +
          ` ${l.priceType} =${Number(l.subtotal)}`,
      );
  const header = (x: Sold) => w.prisma.order.findUniqueOrThrow({ where: { id: x.id } });
  /**
   * The customer's order page: the whole list. `qtys` = boxes of each first-product line (0 takes it off),
   * `other` = the other line's new quantity, `named: false` = the old page, no line ids, order reversed.
   */
  const page = async (x: Sold, o: { qtys?: number[]; other?: number; named?: boolean } = {}) => {
    const named = o.named ?? true;
    let n = 0;
    const items = (await linesOf(x))
      .map((l) => ({
        ...(named ? { orderItemId: l.id } : {}),
        productId: l.productId!,
        qty:
          l.productId === x.p
            ? o.qtys
              ? o.qtys[n++] * BOX
              : Number(l.qty)
            : (o.other ?? Number(l.qty)),
      }))
      .filter((i) => i.qty > 0);
    if (!named) items.reverse();
    await w.inTenant(() =>
      w.orders.updateOrderItems(
        x.id,
        { items, ...(named ? { namesLines: true } : {}) } as any,
        buyer,
        { buyerLineIds: true },
      ),
    );
  };
  /** The office's save: changes only the other line. */
  const office = async (x: Sold) => {
    const l = (await linesOf(x)).find((i) => i.productId === x.other)!;
    await w.inTenant(() =>
      w.orders.updateOrderItems(
        x.id,
        { items: [{ id: l.id, qty: Number(l.qty) + 1 }] } as any,
        w.jwt,
      ),
    );
  };
  const product = (x: Sold, data: Line) => w.prisma.product.update({ where: { id: x.p }, data });
  const customer = (data: Line) => w.prisma.customer.update({ where: { id: w.customerId }, data });

  // [what changed since the sale, the stored line, the change, the line as stored]
  const CASES: Array<[string, Line, (x: Sold) => Promise<unknown>, string]> = [
    [
      "a buy-2-get-1 deal ended",
      boxes(3, { ...PROMO, promoFreeUnits: 1 }),
      async () => 0,
      "3 @12 free 1 PROMO =24",
    ],
    [
      "the list price rose to 15",
      boxes(3),
      (x) => product(x, { pricePerUnit: 15 }),
      "3 @12 STANDARD =36",
    ],
    [
      "the customer moved to tier 2 (14)",
      boxes(3),
      async (x) => [await product(x, { priceTier2: 14 }), await customer({ pricingTier: 2 })],
      "3 @12 STANDARD =36",
    ],
    [
      "the customer's own price was removed",
      boxes(3, { unitPrice: 9, priceType: "SPECIAL", originalPrice: 12 }),
      async () => 0,
      "3 @9 SPECIAL =27",
    ],
    [
      "a 25% deal ended",
      boxes(3, { ...PROMO, unitPrice: 9, originalPrice: 12 }),
      async () => 0,
      "3 @9 PROMO =27",
    ],
    [
      "an older box row with no pack size, at a staff price",
      boxes(3, { ...STAFF, unitsPerBox: null }),
      async () => 0,
      "3 @8 DISCOUNTED =24",
    ],
    [
      "a staff price with a free box",
      boxes(3, { ...STAFF, promoFreeUnits: 1 }),
      async () => 0,
      "3 @8 free 1 DISCOUNTED =16",
    ],
    [
      "a line kept in packs, no boxes or pieces on the row",
      boxes(3, { qty: 3, boxes: null, pieces: null, unitsPerBox: null, unitPrice: 60 }),
      (x) => product(x, { pricePerUnit: 75 }),
      "null @60 STANDARD =180",
    ],
  ];

  it.each(CASES)(
    "untouched, %s: stays as stored, and a second save moves nothing",
    async (_n, line, change, kept) => {
      const x = await sell([line]);
      await change(x);
      await page(x, { other: 2 });
      expect(await read(x)).toEqual([kept]);
      const total = Number((await header(x)).total);
      expect(total).toBe(Number(kept.split("=")[1]) + 10);
      await page(x, { other: 2 });
      expect(await read(x)).toEqual([kept]);
      expect(Number((await header(x)).total)).toBe(total);
    },
  );

  it.each(CASES)("staff save, %s: stays as stored", async (_n, line, change, kept) => {
    const x = await sell([line]);
    await change(x);
    await office(x);
    expect(await read(x)).toEqual([kept]);
  });

  it("the old page (no line ids, lines reversed) keeps it too", async () => {
    const x = await sell([boxes(3)]);
    await product(x, { pricePerUnit: 15 });
    await page(x, { other: 2, named: false });
    expect(await read(x)).toEqual(["3 @12 STANDARD =36"]);
  });

  it("cheaper still reaches an untouched line: a lower price, a deal started since", async () => {
    const x = await sell([boxes(3)]);
    await product(x, { pricePerUnit: 10 });
    await page(x, { other: 2 });
    expect(await read(x)).toEqual(["3 @10 STANDARD =30"]);
    const y = await sell([boxes(3)]);
    state.promos = BUY2GET1;
    await page(y, { other: 2 });
    expect(await read(y)).toEqual(["3 @12 free 1 PROMO =24"]);
  });

  const ENDED = () => sell([boxes(3, { ...PROMO, promoFreeUnits: 1 })]);

  it("History records an untouched line at its stored amounts", async () => {
    const x = await ENDED();
    await page(x, { other: 2 });
    const rev = await w.prisma.orderRevision.findFirstOrThrow({ where: { orderId: x.id } });
    const l = (rev.snapshot as any).lineItems.find((i: any) => i.productId === x.p);
    expect([l.boxes, l.unitPrice, l.priceType, l.subtotal]).toEqual([3, 12, "PROMO", 24]); // as sold
  });

  // owner: the free box earned from a deal that ended stays at any new quantity, for both saves alike
  it.each([
    [2, 24],
    [4, 36],
    [6, 60],
  ])(
    "ended deal, quantity changed to %i boxes: %i.00, customer and staff alike",
    async (n, money) => {
      const x = await ENDED();
      await page(x, { qtys: [n] });
      const y = await ENDED();
      const l = (await linesOf(y)).find((i) => i.productId === y.p)!;
      await w.inTenant(() =>
        w.orders.updateOrderItems(
          y.id,
          { items: [{ id: l.id, qty: n * BOX, boxes: n, pieces: 0 }] } as any,
          w.jwt,
        ),
      );
      for (const o of [x, y]) expect((await read(o))[0].split("=")[1]).toBe(String(money));
    },
  );

  // W-2973 (owner: "All 3 at $35.00"): [what, the stored line, pieces after, price now, deal now, the line as saved]
  const SPECIAL = { unitPrice: 9, priceType: "SPECIAL", originalPrice: 12 };
  const PACKS = { qty: 3, boxes: null, pieces: null, unitsPerBox: null, unitPrice: 60 };
  it.each<[string, Line, number, number, any[], string]>([
    ["the price rose", boxes(3), 48, 15, [], "4 @12 STANDARD =48"],
    ["the price fell", boxes(3), 48, 11, [], "4 @11 STANDARD =44"],
    ["loose pieces added, the price rose", boxes(2), 30, 15, [], "2 @12 STANDARD =30"],
    ["sold in packs without a split", boxes(3, PACKS), 4, 75, [], "null @60 STANDARD =240"],
    [
      "an ended free-box deal, the price rose",
      boxes(3, { ...PROMO, promoFreeUnits: 1 }),
      48,
      15,
      [],
      "4 @12 free 1 PROMO =36",
    ],
    [
      "an ended free-box deal, the price fell: today's price, the free box stays",
      boxes(3, { ...PROMO, promoFreeUnits: 1 }),
      48,
      11,
      [],
      "4 @11 free 1 STANDARD =33",
    ],
    [
      "an ended free-box deal, 25% off now",
      boxes(3, { ...PROMO, promoFreeUnits: 1 }),
      72,
      15,
      PERCENT,
      "6 @12 free 1 PROMO =60",
    ],
    [
      "a free-box deal still running",
      boxes(3, { ...PROMO, promoFreeUnits: 1 }),
      72,
      15,
      BUY2GET1,
      "6 @12 free 2 PROMO =48",
    ],
    ["a deal the new count reaches", boxes(3), 48, 15, FROM4, "4 @11.25 PROMO =45"],
    [
      "a 25% deal ended",
      boxes(3, { ...PROMO, unitPrice: 9, originalPrice: 12 }),
      48,
      12,
      [],
      "4 @9 PROMO =36",
    ],
    ["the customer's own price was removed", boxes(3, SPECIAL), 48, 12, [], "4 @9 SPECIAL =36"],
    // not this change, as before it
    ["an agreed price", boxes(3, STAFF), 48, 5, [], "4 @8 DISCOUNTED =32"],
    [
      "an unmarked price above the list",
      boxes(3, { unitPrice: 14 }),
      48,
      12,
      [],
      "4 @12 STANDARD =48",
    ],
    [
      "an old split that can't say its pack",
      boxes(0, { qty: 6, pieces: 6, unitsPerBox: null, subtotal: 6 }),
      24,
      15,
      [],
      "2 @15 STANDARD =30",
    ],
  ])("a changed count, %s", async (_what, line, pieces, price, deals, want) => {
    const x = await sell([line]);
    await product(x, { pricePerUnit: price });
    state.promos = deals;
    await page(x, { qtys: [pieces / BOX] });
    expect(await read(x)).toEqual([want]);
    await page(x, { other: 2 });
    expect(await read(x)).toEqual([want]);
  });

  // W-2973, the ruling's rows: [what, the stored line, boxes after, price now, deals now, deals ended, the line as saved]
  const FREE1 = { ...PROMO, promoFreeUnits: 1 };
  const AT9 = { ...PROMO, unitPrice: 9, originalPrice: 12 };
  const TWO_BREAKS = [...deal("QTY_BREAK", 10, 48), { ...deal("QTY_BREAK", 25, 96)[0], id: "b2" }];
  it.each<[string, Line, number, number, any[], any[], string]>([
    ["the price rose", boxes(3), 2, 15, [], [], "2 @12 STANDARD =24"],
    ["the price fell", boxes(3), 2, 11, [], [], "2 @11 STANDARD =22"],
    ["a free box, its deal ended", boxes(3, FREE1), 2, 15, [], [], "2 @12 STANDARD =24"],
    ["a free box, its deal runs", boxes(3, FREE1), 2, 15, BUY2GET1, [], "2 @12 STANDARD =24"],
    [
      "two free boxes, the deal runs",
      boxes(6, { ...PROMO, promoFreeUnits: 2 }),
      4,
      15,
      BUY2GET1,
      [],
      "4 @12 free 1 PROMO =36",
    ],
    ["25% off runs", boxes(3, AT9), 2, 15, PERCENT, [], "2 @9 PROMO =18"],
    ["25% off ended", boxes(3, AT9), 2, 12, [], [], "2 @9 PROMO =18"],
    ["the customer's own price was removed", boxes(3, SPECIAL), 2, 12, [], [], "2 @9 SPECIAL =18"],
    ["a break lost", boxes(4, AT9), 3, 12, FROM4, [], "3 @12 STANDARD =36"],
    ["a break lost, the price rose", boxes(4, AT9), 3, 15, FROM4, [], "3 @12 STANDARD =36"],
    ["a break lost, the price fell", boxes(4, AT9), 3, 10, FROM4, [], "3 @10 STANDARD =30"],
    ["a break still earned", boxes(6, AT9), 5, 15, FROM4, [], "5 @9 PROMO =45"],
    ["from 25% down to 10%", boxes(8, AT9), 5, 15, TWO_BREAKS, [], "5 @10.8 PROMO =54"],
    ["an ended break lost", boxes(4, AT9), 3, 12, [], FROM4, "3 @12 STANDARD =36"],
    ["an ended break lost, the price rose", boxes(4, AT9), 3, 15, [], FROM4, "3 @12 STANDARD =36"],
    [
      "an ended break, 25% off for everybody now",
      boxes(4, AT9),
      3,
      12,
      PERCENT,
      FROM4,
      "3 @9 PROMO =27",
    ],
    ["packs without a split", boxes(3, PACKS), 2, 75, [], [], "null @60 STANDARD =120"],
    [
      "packs without a split, a break lost",
      boxes(4, { ...PACKS, ...PROMO, qty: 4, unitPrice: 45, originalPrice: 60 }),
      3,
      75,
      FROM4,
      [],
      "null @60 STANDARD =180",
    ],
    ["an agreed price", boxes(3, STAFF), 2, 15, [], [], "2 @8 DISCOUNTED =16"],
  ])("fewer, %s", async (_what, line, n, price, deals, ended, want) => {
    const x = await sell([line]);
    await product(x, { pricePerUnit: price });
    Object.assign(state, { promos: deals, ended });
    await page(x, { qtys: [line.boxes == null ? n / BOX : n] });
    expect(await read(x)).toEqual([want]);
    await page(x, { other: 2 });
    expect(await read(x)).toEqual([want]);
  });

  // R-6101: more, the deal ends, then fewer. Never dearer than before W-2973 (the last column).
  it.each<[string, Line, number, any[], [number, string], [number, string], number]>([
    [
      "buy 5 get 1",
      boxes(5),
      15,
      deal("BUY_N_GET_M", 1, 5),
      [12, "12 @12 STANDARD =144"],
      [6, "6 @12 STANDARD =72"],
      75,
    ],
    [
      "buy 2 get 1, price 18",
      boxes(3),
      18,
      BUY2GET1,
      [6, "6 @12 STANDARD =72"],
      [4, "4 @12 STANDARD =48"],
      54,
    ],
    [
      "buy 2 get 1, price 20",
      boxes(3),
      20,
      BUY2GET1,
      [6, "6 @12 STANDARD =72"],
      [5, "5 @12 STANDARD =60"],
      80,
    ],
    [
      "sold at an ended 25%",
      boxes(5, AT9),
      15,
      BUY2GET1,
      [10, "10 @9 PROMO =90"],
      [8, "8 @9 PROMO =72"],
      90,
    ],
    [
      "sold with a free box",
      boxes(3, FREE1),
      15,
      BUY2GET1,
      [6, "6 @12 free 2 PROMO =48"],
      [4, "4 @12 free 1 PROMO =36"],
      45,
    ],
    ["25% off", boxes(3), 15, PERCENT, [6, "6 @11.25 PROMO =67.5"], [4, "4 @11.25 PROMO =45"], 60],
    [
      "25% off from 4",
      boxes(3),
      15,
      FROM4,
      [6, "6 @11.25 PROMO =67.5"],
      [3, "3 @15 STANDARD =45"],
      45,
    ],
  ])("more, the deal ends, then fewer: %s", async (_w, line, price, deals, more, fewer, live) => {
    const x = await sell([line]);
    await w.inTenant(() => invoices.createInvoiceFromOrder(x.id));
    await product(x, { pricePerUnit: price });
    for (const [[n, want], promos, ended] of [
      [more, deals, []],
      [fewer, [], deals],
    ] as const) {
      Object.assign(state, { promos, ended });
      await page(x, { qtys: [n] });
      expect(await read(x)).toEqual([want]);
      const inv = await w.prisma.invoice.findFirstOrThrow({
        where: { orderId: x.id, status: { not: "VOID" } },
      });
      // the other line is 5.00, or 3.75 once a 25% deal reached it
      expect(Number(inv.total)).toBe(Number((await header(x)).total));
      const other = Number(inv.total) - Number(want.split("=")[1]);
      expect([5, 3.75]).toContain(other);
    }
    expect(Number(fewer[1].split("=")[1])).toBeLessThanOrEqual(live);
  });

  it.each([
    [4, "4 @9 PROMO =36"],
    [7, "7 @9 PROMO =63"],
  ])("a product packed differently since, 5 to %i, with its draft invoice", async (n, want) => {
    const x = await sell([boxes(5, AT9)]);
    await w.inTenant(() => invoices.createInvoiceFromOrder(x.id));
    await product(x, { unitsPerBox: 24, pricePerUnit: 22 });
    for (const change of [{ qtys: [n] }, { other: 2 }]) {
      await page(x, change);
      expect(await read(x)).toEqual([want]);
      const inv = await w.prisma.invoice.findFirstOrThrow({
        where: { orderId: x.id, status: { not: "VOID" } },
      });
      expect(Number(inv.total)).toBe(n * 9 + 5 * (change.other ?? 1));
    }
  });

  // 25% off for everybody and 25% off from 4 boxes, both over: the day the price was chosen tells which one gave it.
  const DAY = 86_400_000;
  const ago = (n: number) => new Date(Date.now() - n * DAY);
  const ran = (d: any[], from: number, to: number) => {
    const { type, value, minQty } = d[0];
    return { type, value, minQty, startsAt: ago(from), endsAt: ago(to) };
  };
  const promotion = (name: string, data: Line) =>
    w.prisma.promotion.create({ data: { ...T, name, ...data } as any });
  it.each<[string, any, any, string]>([
    ["the 25% for everybody", ran(PERCENT, 9, 7), ran(FROM4, 6, 4), "3 @9 PROMO =27"],
    ["the break", ran(PERCENT, 6, 4), ran(FROM4, 9, 7), "3 @12 STANDARD =36"],
    [
      "the break, the other one over before",
      ran(PERCENT, 12, 9),
      ran(FROM4, 9, 7),
      "3 @12 STANDARD =36",
    ],
    ["both on that day", ran(PERCENT, 9, 7), ran(FROM4, 9, 7), "3 @9 PROMO =27"],
    [
      "the break, the other one switched off before",
      { ...ran(PERCENT, 10, 1), isActive: false, updatedAt: ago(9) },
      ran(FROM4, 9, 7),
      "3 @12 STANDARD =36",
    ],
  ])(
    "sold at 9.00 by %s, raised, then fewer, with its draft invoice",
    async (_w, flat, brk, want) => {
      const x = await sell([boxes(4, { ...AT9, pricedAt: ago(8) })], { createdAt: ago(20) });
      await w.inTenant(() => invoices.createInvoiceFromOrder(x.id));
      await product(x, { pricePerUnit: 15 });
      await promotion("flat", flat);
      await promotion("break", brk);
      for (const [change, line] of [
        [{ qtys: [5] }, "5 @9 PROMO =45"],
        [{ qtys: [3] }, want],
        [{ other: 2 }, want],
      ] as const) {
        await page(x, change as any);
        expect(await read(x)).toEqual([line]);
        const inv = await w.prisma.invoice.findFirstOrThrow({
          where: { orderId: x.id, status: { not: "VOID" } },
        });
        expect(Number(inv.total)).toBe(Number((await header(x)).total));
      }
    },
  );

  // R-6158, R-6159: the order made last takes the line over, and the break ended before that order was made.
  it.each([
    ["", 12],
    ["", 15],
    [", joined before prices had their own time", 12],
    [", joined before prices had their own time", 15],
  ])("a break lost after two orders were joined%s, list price now %i", async (old, price) => {
    await w.prisma.order.updateMany({ where: T, data: { status: "CANCELLED" } });
    const line = boxes(4, { ...AT9, pricedAt: ago(8), createdAt: ago(8) });
    const a = await sell([line], { createdAt: ago(8) });
    await sell([], { createdAt: ago(5) });
    await promotion("break", ran(FROM4, 9, 7));
    await promotion("long over", { ...ran(FROM4, 99, 90), value: 20, minQty: 36 });
    await w.inTenant(() => w.orders.mergeAllPendingForCustomer(w.customerId));
    const { orderId: id } = await w.prisma.orderItem.findFirstOrThrow({
      where: { productId: a.p },
    });
    expect(id).not.toBe(a.id);
    const x = { ...a, id };
    expect(await read(x)).toEqual(["4 @9 PROMO =36"]);
    if (old)
      await w.prisma.orderItem.updateMany({
        where: { productId: a.p },
        data: { pricedAt: null, createdAt: ago(5) },
      });
    await product(x, { pricePerUnit: price });
    for (const change of [{ qtys: [3] }, { other: 2 }]) {
      await page(x, change);
      expect(await read(x)).toEqual(["3 @12 STANDARD =36"]);
    }
  });

  it("the promotions an order may have been sold under: every one of its products that ever ran", async () => {
    const service = new PromotionsService(w.prisma as any, {} as any);
    const add = (name: string, over: Line) => promotion(name, { ...ran(FROM4, 9, -9), ...over });
    await add("running", {});
    await add("flat", { type: "PERCENT", minQty: null });
    await add("over", { endsAt: ago(6) });
    await add("switched off", { isActive: false });
    await add("not started", { startsAt: ago(-1) });
    const [mine, theirs] = [await w.product(`m${++seq}`, 1), await w.product(`t${++seq}`, 1)];
    for (const [name, ids] of [
      ["for both", [mine, theirs]],
      ["for another product", [theirs]],
    ] as const)
      await add(name, {
        scope: "PRODUCTS",
        products: { create: ids.map((productId) => ({ productId, ...T })) },
      });
    const found = await w.inTenant(() => service.everRan([mine]));
    expect(found.map((p: any) => p.name).sort()).toEqual([
      "flat",
      "for both",
      "over",
      "running",
      "switched off",
    ]);
    expect(found.find((p: any) => p.name === "for both")!.productIds).toEqual([mine]);
  });

  it("a raise that a changed category tax splits in two keeps the price it was sold at", async () => {
    const c = await w.prisma.trackedCategory.create({
      data: { ...T, name: `c${++seq}`, taxType: "EXCISE_PER_UNIT", rate: 0.2 } as any,
    });
    const x = await sell([
      boxes(3, {
        trackedCategoryId: c.id,
        categoryTaxType: "EXCISE_PER_UNIT",
        categoryTaxRate: 0.1,
        categoryPriceIncludesTax: false,
      }),
    ]);
    await product(x, { pricePerUnit: 15, trackedCategoryId: c.id });
    await page(x, { qtys: [4] });
    expect(await read(x)).toEqual(["3 @12 STANDARD =36", "1 @12 STANDARD =12"]);
    await w.prisma.orderItem.deleteMany({ where: { orderId: x.id } });
    await product(x, { trackedCategoryId: null });
    await w.prisma.trackedCategory.delete({ where: { id: c.id } });
  });

  it("the sent invoice of the order follows a raised line at its own price", async () => {
    const x = await sell([boxes(3)]);
    await w.inTenant(() => invoices.createInvoiceFromOrder(x.id));
    const inv = await w.prisma.invoice.findFirstOrThrow({ where: { orderId: x.id } });
    await w.prisma.invoice.update({ where: { id: inv.id }, data: { status: "SENT" } });
    await product(x, { pricePerUnit: 15 });
    for (const change of [{ qtys: [4] }, { other: 1 }]) {
      await page(x, change);
      expect(await read(x)).toEqual(["4 @12 STANDARD =48"]);
      const items = await w.prisma.invoiceItem.findMany({
        where: { invoice: { orderId: x.id, status: { not: "VOID" } }, productId: x.p },
      });
      expect(items.reduce((n, i) => n + Number(i.subtotal), 0)).toBe(48);
    }
  });

  it("a save that is tried again starts from the list as sent (W-3055, cured by W-3803)", async () => {
    const x = await sell([boxes(1, { qty: 18, pieces: 6, subtotal: 18 })]);
    const spy = jest.spyOn(w.orders as any, "syncCompositions").mockImplementationOnce(async () => {
      throw Object.assign(new Error("deadlock detected"), { code: "40P01" });
    });
    try {
      await page(x, { other: 2 });
      expect(spy).toHaveBeenCalledTimes(2);
    } finally {
      spy.mockRestore();
    }
    expect(await read(x)).toEqual(["1 @12 STANDARD =18"]);
    expect(Number((await header(x)).total)).toBe(28);
  });

  it("today's deals apply as before: a running free-box deal, or a price deal that gives more", async () => {
    const x = await ENDED();
    state.promos = BUY2GET1;
    await page(x, { qtys: [6] });
    expect(await read(x)).toEqual(["6 @12 free 2 PROMO =48"]);
    const y = await ENDED();
    state.promos = PERCENT;
    await page(y, { qtys: [2] });
    expect(await read(y)).toEqual(["2 @9 PROMO =18"]);
  });

  // one product on two lines: 1 box (free) then 3 boxes under buy 2 get 1
  // one product on TWO lines, stored or sent: the free boxes belong to the product (W-3154)
  const free = { ...PROMO, promoFreeUnits: 1 };
  const SHARED = () => [boxes(1, free), boxes(3, PROMO)];
  const D12 = "1 @12 STANDARD =12";
  it.each<[string, any[], number, number[], string[]]>([
    ["live deal, one line reduced", BUY2GET1, 12, [1, 1], [D12, D12]],
    ["live deal, one line removed", BUY2GET1, 12, [1, 0], [D12]],
    [
      "live deal, one line raised",
      BUY2GET1,
      12,
      [1, 5],
      ["1 @12 free 1 PROMO =0", "5 @12 free 1 PROMO =48"],
    ],
    ["ended deal, one line reduced", [], 12, [1, 1], [D12, D12]],
    [
      "price 15, one line raised",
      BUY2GET1,
      15,
      [1, 5],
      ["1 @12 free 1 PROMO =0", "5 @12 free 1 PROMO =48"],
    ],
    ["price 15, one line reduced", BUY2GET1, 15, [1, 1], [D12, D12]],
  ])("two lines, %s", async (_n, promos, price, qtys, want) => {
    const x = await sell(SHARED());
    await product(x, { pricePerUnit: price });
    state.promos = promos;
    await page(x, { qtys });
    expect(await read(x)).toEqual(want);
  });

  const BROKE = { ...PROMO, unitPrice: 9, originalPrice: 12 };
  it.each([
    ["the list price 12", { pricePerUnit: 12 }, 1, D12],
    ["the list price rose to 15", { pricePerUnit: 15 }, 1, D12],
    ["the customer moved to tier 2 (14)", { priceTier2: 14 }, 2, D12],
    ["the list price fell to 10", { pricePerUnit: 10 }, 1, "1 @10 STANDARD =10"],
  ])("two lines and a lost quantity break, %s", async (_what, data, tier, line) => {
    const x = await sell([boxes(1, BROKE), boxes(3, BROKE), boxes(1, STAFF)]);
    state.promos = FROM4;
    await product(x, data);
    await customer({ pricingTier: tier });
    await page(x, { qtys: [1, 1, 1] });
    await page(x, { other: 2 });
    expect(await read(x)).toEqual([line, line, "1 @8 DISCOUNTED =8"]);
  });

  const money = async (x: Sold) =>
    (await linesOf(x))
      .filter((l) => l.productId === x.p)
      .reduce((n, l) => n + Number(l.subtotal), 0);
  const TEN = deal("QTY_BREAK", 10, 48);
  it.each<[string, Line[], any[], number, number[] | undefined, number]>([
    [
      "3 + 3 under a running deal, another product changed",
      [boxes(3, free), boxes(3, free)],
      BUY2GET1,
      12,
      undefined,
      48,
    ],
    [
      "an ended 25% line, the second line taken off",
      [boxes(3, BROKE), boxes(2)],
      TEN,
      12,
      [3, 0],
      27,
    ],
    ["price 15, the second line taken off", [boxes(3, free), boxes(3)], BUY2GET1, 15, [3, 0], 24],
    ["price 20, the second line taken off", [boxes(3, free), boxes(3)], BUY2GET1, 20, [3, 0], 24],
    [
      "the boxes that earned the free ones taken off",
      [boxes(10, { ...PROMO, promoFreeUnits: 10 }), boxes(20, PROMO)],
      [],
      12,
      [10, 0],
      84,
    ],
  ])("two lines, %s", async (_n, lines, promos, price, qtys, want) => {
    const x = await sell(lines);
    await product(x, { pricePerUnit: price });
    state.promos = promos;
    await page(x, qtys ? { qtys } : { other: 2 });
    expect(await money(x)).toBe(want);
  });

  // W-3154, the ruling's rows: one product on several lines, each at the price it was sold at
  const loose = (n: number, unitPrice: number, over: Line = {}): Line => ({
    ...boxes(n, { qty: n, boxes: null, pieces: null, unitsPerBox: null, unitPrice }),
    ...over,
  });
  const LOOSE = { unitsPerBox: null };
  const typed = { ...STAFF, unitPrice: 33, originalPrice: 35 };
  const caseOf = { unitPrice: 35, unitLabel: "Case" };
  type Two = {
    lines: Line[];
    list: number;
    promos?: any[];
    ended?: any[];
    /** The new count of each line (pieces of a box line); none = the list as it is. */
    to?: number[];
    /** Boxes (or units) of the product sent as a new line. */
    add?: number;
    product?: Line;
    tier?: number;
    /** The category tax changed since: a raise is split in two. */
    split?: boolean;
    /** The cart sends the first line in boxes, however it was sold. */
    inBoxes?: number;
    want: string[];
  };
  const ROWS: Array<[string, Two]> = [
    [
      "one of them typed, the price rose",
      {
        lines: [loose(2, 35), loose(1, 33, typed)],
        product: LOOSE,
        list: 36,
        want: ["null @35 STANDARD =70", "null @33 DISCOUNTED =33"],
      },
    ],
    [
      "the price lies between the two",
      {
        lines: [loose(2, 35), loose(3, 32)],
        product: LOOSE,
        list: 34,
        want: ["null @34 STANDARD =68", "null @32 STANDARD =96"],
      },
    ],
    [
      "the first raised",
      {
        lines: [loose(2, 35), loose(1, 35)],
        product: LOOSE,
        list: 36,
        to: [3, 1],
        want: ["null @35 STANDARD =105", "null @35 STANDARD =35"],
      },
    ],
    [
      "two free boxes, the deal runs",
      {
        lines: [boxes(3, free), boxes(3, free)],
        list: 15,
        promos: BUY2GET1,
        want: ["3 @12 free 1 PROMO =24", "3 @12 free 1 PROMO =24"],
      },
    ],
    [
      "two free boxes, the deal ended, 25% runs",
      {
        lines: [boxes(3, free), boxes(3, free)],
        list: 12,
        promos: PERCENT,
        want: ["3 @12 free 1 PROMO =24", "3 @12 free 1 PROMO =24"],
      },
    ],
    [
      "two free boxes, the deal ended, one line taken off",
      {
        lines: [boxes(3, free), boxes(3, free)],
        list: 15,
        to: [36, 0],
        want: ["3 @12 free 1 PROMO =24"],
      },
    ],
    [
      "guard: a free-box deal started since",
      {
        lines: [boxes(2), boxes(1)],
        list: 15,
        promos: BUY2GET1,
        want: ["2 @15 free 1 PROMO =15", "1 @15 PROMO =15"],
      },
    ],
    [
      "a break they earned together is lost",
      {
        lines: [boxes(2, BROKE), boxes(2, BROKE)],
        list: 15,
        promos: FROM4,
        to: [24, 12],
        want: ["2 @12 STANDARD =24", "1 @12 STANDARD =12"],
      },
    ],
    [
      "the same break, ended",
      {
        lines: [boxes(2, BROKE), boxes(2, BROKE)],
        list: 15,
        ended: FROM4,
        to: [24, 12],
        want: ["2 @12 STANDARD =24", "1 @12 STANDARD =12"],
      },
    ],
    [
      "one line down, the other up: the break is still earned",
      {
        lines: [boxes(2, BROKE), boxes(2, BROKE)],
        list: 15,
        promos: FROM4,
        to: [12, 36],
        want: ["1 @9 PROMO =9", "3 @9 PROMO =27"],
      },
    ],
    [
      "from 25% down to 10%",
      {
        lines: [boxes(4, BROKE), boxes(4, BROKE)],
        list: 15,
        promos: TWO_BREAKS,
        to: [48, 12],
        want: ["4 @10.8 PROMO =43.2", "1 @10.8 PROMO =10.8"],
      },
    ],
    [
      "one line alone reaches a break of today",
      {
        lines: [boxes(5), boxes(3, BROKE)],
        list: 12,
        promos: TEN,
        want: ["5 @10.8 PROMO =54", "3 @9 PROMO =27"],
      },
    ],
    [
      "a box line beside a Case line",
      {
        lines: [boxes(3), boxes(1, caseOf)],
        list: 15,
        want: ["3 @12 STANDARD =36", "1 @35 STANDARD =35"],
      },
    ],
    [
      "a box line raised beside a Case line",
      {
        lines: [boxes(3), boxes(1, caseOf)],
        list: 15,
        to: [48, 12],
        want: ["4 @12 STANDARD =48", "1 @35 STANDARD =35"],
      },
    ],
    [
      "more of it sent as a new line",
      {
        lines: [loose(2, 35)],
        product: LOOSE,
        list: 36,
        add: 1,
        want: ["null @35 STANDARD =70", "null @36 STANDARD =36"],
      },
    ],
    [
      "boxes with loose pieces",
      {
        lines: [boxes(1, { qty: 18, pieces: 6, subtotal: 18 }), boxes(2)],
        list: 15,
        to: [30, 24],
        want: ["2 @12 STANDARD =30", "2 @12 STANDARD =24"],
      },
    ],
    [
      "packs without a split",
      {
        lines: [boxes(3, PACKS), boxes(2, { ...PACKS, qty: 2 })],
        list: 75,
        to: [2, 3],
        want: ["null @60 STANDARD =120", "null @60 STANDARD =180"],
      },
    ],
    [
      "repacked since to 24",
      {
        lines: [boxes(3), boxes(2)],
        list: 30,
        product: { unitsPerBox: 24 },
        to: [48, 24],
        want: ["4 @12 STANDARD =48", "2 @12 STANDARD =24"],
      },
    ],
    [
      "the tier moved and an own price was removed",
      {
        lines: [boxes(3), boxes(2, SPECIAL)],
        list: 12,
        product: { priceTier2: 14 },
        tier: 2,
        to: [24, 36],
        want: ["2 @12 STANDARD =24", "3 @9 SPECIAL =27"],
      },
    ],
    [
      "a staff price with a free box beside a raised line",
      {
        lines: [boxes(3, { ...STAFF, promoFreeUnits: 1 }), boxes(1)],
        list: 15,
        to: [36, 24],
        want: ["3 @8 free 1 DISCOUNTED =16", "2 @12 STANDARD =24"],
      },
    ],
    [
      "a raise split by the category tax",
      {
        lines: [loose(2, 35)],
        product: LOOSE,
        list: 36,
        to: [3],
        split: true,
        want: ["null @35 STANDARD =70", "null @35 STANDARD =35"],
      },
    ],
    [
      "the same, a typed price",
      {
        lines: [loose(2, 33, typed)],
        product: LOOSE,
        list: 36,
        to: [3],
        split: true,
        want: ["null @33 DISCOUNTED =66", "null @33 DISCOUNTED =33"],
      },
    ],
    [
      "the same, a free box, its deal ended",
      {
        lines: [boxes(3, free)],
        list: 15,
        to: [48],
        split: true,
        want: ["3 @12 free 1 PROMO =24", "1 @12 PROMO =12"],
      },
    ],
    [
      "the same, a break still earned",
      {
        lines: [boxes(4, BROKE)],
        list: 15,
        promos: FROM4,
        to: [60],
        split: true,
        want: ["4 @9 PROMO =36", "1 @9 PROMO =9"],
      },
    ],
    [
      "the same, a typed price with a free box doubled: the box is given once",
      {
        lines: [boxes(3, { ...STAFF, promoFreeUnits: 1 })],
        list: 15,
        to: [72],
        split: true,
        want: ["3 @8 free 1 DISCOUNTED =16", "3 @8 DISCOUNTED =24"],
      },
    ],
    // #6386, the second round: two whole answers, never the free boxes of both
    ...[BUY2GET1, []].flatMap((promos): Array<[string, Two]> => {
      const deal = promos.length ? "the deal runs" : "the deal ended";
      return [
        [
          `the same, 2 boxes with 2 free to 4, the other line off, ${deal}`,
          {
            lines: [boxes(2, { ...PROMO, promoFreeUnits: 2 }), boxes(4, PROMO)],
            list: 12,
            promos,
            to: [48, 0],
            split: true,
            want: ["2 @12 free 1 PROMO =12", "2 @12 PROMO =24"],
          },
        ],
        [
          `the same, 3 boxes with 2 free to 6, the other line off, ${deal}`,
          {
            lines: [boxes(3, { ...PROMO, promoFreeUnits: 2 }), boxes(3, PROMO)],
            list: 12,
            promos,
            to: [72, 0],
            split: true,
            want: ["3 @12 free 2 PROMO =12", "3 @12 PROMO =36"],
          },
        ],
      ];
    }),
    [
      "packs sent in boxes beside a box line: today's free boxes only",
      {
        lines: [
          boxes(3, { ...PACKS, ...PROMO, unitPrice: 12, promoFreeUnits: 2 }),
          boxes(3, PROMO),
        ],
        list: 12,
        promos: BUY2GET1,
        inBoxes: 4,
        want: ["4 @12 free 2 PROMO =24", "3 @12 PROMO =36"],
      },
    ],
    [
      "a typed line's split raise beside a free box: today's answer, whole",
      {
        lines: [boxes(1, { ...STAFF, unitPrice: 10 }), boxes(3, free)],
        list: 12,
        promos: BUY2GET1,
        to: [48, 36],
        split: true,
        want: ["1 @10 DISCOUNTED =10", "3 @12 PROMO =36", "3 @12 free 2 PROMO =12"],
      },
    ],
    [
      "a typed line's split raise that reaches a break: today's answer, whole",
      {
        lines: [boxes(3), boxes(2, STAFF)],
        list: 12,
        promos: FROM4,
        to: [36, 36],
        split: true,
        want: ["3 @9 PROMO =27", "2 @8 DISCOUNTED =16", "1 @9 PROMO =9"],
      },
    ],
    [
      "a typed line's split raise, two deals: the second save moves nothing",
      {
        lines: [boxes(6, { ...STAFF, unitPrice: 10 }), boxes(8, { unitPrice: 13 })],
        list: 15,
        promos: [...PERCENT, ...BUY2GET1],
        to: [96, 36],
        split: true,
        want: ["6 @10 DISCOUNTED =60", "2 @10 DISCOUNTED =20", "3 @15 free 1 PROMO =30"],
      },
    ],
    [
      "a split raise, the free box earned stays when the price fell",
      {
        lines: [boxes(3, free)],
        list: 11,
        to: [48],
        split: true,
        want: ["3 @11 free 1 STANDARD =22", "1 @11 STANDARD =11"],
      },
    ],
    [
      "a new line reaches a break beside boxes that keep their price",
      {
        lines: [boxes(3, { unitPrice: 10 })],
        list: 15,
        promos: FROM4,
        add: 1,
        want: ["3 @10 STANDARD =30", "null @11.25 PROMO =11.25"],
      },
    ],
  ];
  it.each(ROWS)("several lines, %s: page, save, second save and invoice alike", async (_n, r) => {
    const x = await sell(r.lines);
    await product(x, {
      pricePerUnit: r.list,
      ...r.product,
    });
    if (r.tier) await customer({ pricingTier: r.tier });
    if (r.lines.some((l) => l.unitLabel))
      await w.prisma.productUnit.create({
        data: { ...T, productId: x.p, label: "Case", factorToBase: BOX, price: 36 } as any,
      });
    const c = r.split
      ? await w.prisma.trackedCategory.create({
          data: { ...T, name: `c${++seq}`, taxType: "EXCISE_PER_UNIT", rate: 0.05 } as any,
        })
      : null;
    if (c) await product(x, { trackedCategoryId: c.id });
    await w.inTenant(() => invoices.createInvoiceFromOrder(x.id));
    Object.assign(state, { promos: r.promos ?? [], ended: r.ended ?? [] });
    let n = 0;
    const items: any[] = (await linesOf(x)).map((l) => ({
      orderItemId: l.id,
      productId: l.productId!,
      qty: (l.productId === x.p ? r.to?.[n++] : 2) ?? Number(l.qty),
    }));
    if (r.add) items.push({ productId: x.p, qty: r.add });
    if (r.inBoxes) Object.assign(items[0], { qty: r.inBoxes * BOX, boxes: r.inBoxes, pieces: 0 });
    const list = () =>
      ({ items: items.filter((i) => i.qty > 0).map((i) => ({ ...i })), namesLines: true }) as any;
    const asked: any = await w.inTenant(() => askEditTotal(w.orders, x.id, list(), buyer));
    await w.inTenant(() => w.orders.updateOrderItems(x.id, list(), buyer, { buyerLineIds: true }));
    expect(await read(x)).toEqual(r.want);
    const sum = r.want.reduce((t, l) => t + Number(l.split("=")[1]), 0);
    const ofP = (ls: any[]) =>
      ls.filter((l) => l.productId === x.p).reduce((t, l) => t + Number(l.subtotal), 0);
    expect(ofP(asked.lines)).toBeCloseTo(sum, 2);
    const again = (await linesOf(x)).map((l) => ({
      orderItemId: l.id,
      productId: l.productId!,
      qty: l.productId === x.p ? Number(l.qty) : 3,
    }));
    await w.inTenant(() =>
      w.orders.updateOrderItems(x.id, { items: again, namesLines: true } as any, buyer, {
        buyerLineIds: true,
      }),
    );
    expect(await read(x)).toEqual(r.want);
    const billed = await w.prisma.invoiceItem.findMany({
      where: { invoice: { orderId: x.id, status: { not: "VOID" } }, productId: x.p },
    });
    expect(ofP(billed)).toBeCloseTo(sum, 2);
    if (!c) return;
    await w.prisma.invoice.deleteMany({ where: { orderId: x.id } });
    await w.prisma.orderItem.deleteMany({ where: { orderId: x.id } });
    await product(x, { trackedCategoryId: null });
    await w.prisma.trackedCategory.delete({ where: { id: c.id } });
  });

  it("several lines, the office's save: every line stays as stored", async () => {
    const x = await sell([boxes(3, free), boxes(2, BROKE)]);
    await product(x, { pricePerUnit: 15 });
    await office(x);
    expect(await read(x)).toEqual(["3 @12 free 1 PROMO =24", "2 @9 PROMO =18"]);
  });

  it("a second line added beside the untouched one: two lines in the new save", async () => {
    const x = await ENDED();
    const lines = await linesOf(x);
    const items = [
      ...lines.map((l) => ({ orderItemId: l.id, productId: l.productId!, qty: Number(l.qty) })),
      { productId: x.p, qty: 1 },
    ];
    await w.inTenant(() =>
      w.orders.updateOrderItems(x.id, { items, namesLines: true } as any, buyer, {
        buyerLineIds: true,
      }),
    );
    expect(await money(x)).toBe(36);
  });

  it("a product's lines are counted on live lines: an alias, a cancelled line and an empty entry are none", () => {
    const line = { productId: "p", status: "PENDING" } as any;
    const held = new Map([
      ["a", line],
      ["alias", line],
      ["c", { ...line, status: "CANCELLED" }],
    ]);
    const items = [
      { productId: "p", qty: 1 },
      { productId: "p", qty: 0 },
    ];
    const product = planPromos(items, held, [], new Map(), new Set(), true).products.get("p")!;
    expect([product.entries.length, product.was.length]).toEqual([1, 1]);
  });

  it("never both: a price deal of today or the kept free box, whichever costs less", async () => {
    const x = await ENDED();
    state.promos = PERCENT;
    await page(x, { qtys: [6] });
    expect(await read(x)).toEqual(["6 @9 PROMO =54"]);
  });

  it("a staff-priced line with a free box under a running deal keeps the box, as in the office's save", async () => {
    const lines = () => [boxes(3, { ...STAFF, promoFreeUnits: 1 })];
    const [x, y] = [await sell(lines()), await sell(lines())];
    state.promos = BUY2GET1;
    await page(x, { qtys: [4] });
    const [l] = await linesOf(y);
    await w.inTenant(() =>
      w.orders.updateOrderItems(
        y.id,
        { items: [{ id: l.id, qty: 4 * BOX, boxes: 4, pieces: 0 }] } as any,
        w.jwt,
      ),
    );
    expect([await money(x), await money(y)]).toEqual([24, 24]);
  });

  it("loose pieces only with no stored pack cannot say their pack: as before", async () => {
    const x = await sell([
      boxes(0, { ...STAFF, qty: 6, pieces: 6, unitsPerBox: null, subtotal: 4 }),
    ]);
    await product(x, { unitsPerBox: 24 });
    await page(x, { other: 2 });
    expect(await money(x)).toBe(3);
  });

  it("a driver's list is not the customer's: no `products`, so priced as before", () => {
    // a row with no pack snapshot: a driver's save prices it fresh, the customer's keeps it
    const own = { ...boxes(3, { ...STAFF, unitsPerBox: null }), productId: "p" } as any;
    const { priced } = priceReplacedLine({
      product: { id: "p", category: null, pricePerUnit: 12, unitsPerBox: BOX },
      item: { productId: "p", sourceLineId: "a" },
      held: new Map([["a", own]]),
      isBuyerEdit: false,
      user: { role: "DRIVER" },
      groups: new Map(),
      tier: 1,
      buyerPromos: [],
      qtyPieces: 36,
      qtyUnits: 3,
      stickyPrice: null,
      denomination: { boxes: 3, pieces: 0, unitsPerBox: BOX },
    });
    expect(priced.unitPrice).toBe(12);
  });

  it("equal amounts keep the line as stored", async () => {
    const x = await sell([boxes(3)]);
    await product(x, { pricePerUnit: 16 });
    state.promos = PERCENT;
    await page(x, { other: 2 });
    expect(await read(x)).toEqual(["3 @12 STANDARD =36"]);
  });

  // an older box row that does not say its pack: its own split does, whatever the product is packed in today
  const split = async (x: Sold) =>
    (await linesOf(x))
      .filter((l) => l.productId === x.p)
      .map((l) => `${Number(l.qty)} ${l.boxes}+${l.pieces} =${Number(l.subtotal)}`);
  it.each(
    [24, 12, null].flatMap((pack) =>
      [
        ["18 pieces sold 12 a box", 18, 1, 6, 12, 8],
        ["30 pieces sold 24 a box", 30, 1, 6, 24, 8],
        ["2 boxes sold 12 a box", 24, 2, 0, 12, 8],
        ["18 pieces sold 12 a box", 18, 1, 6, 12, 12],
        ["30 pieces sold 24 a box", 30, 1, 6, 24, 12],
      ].map((r) => [...r, pack]),
    ),
  )(
    "no stored pack, %s (%i = %i+%i, pack %i, %i a box), product now %s a box: unmoved",
    async (_what, qty, n, pieces, sold, price, pack) => {
      const sub =
        (n as number) * (price as number) +
        ((pieces as number) * (price as number)) / (sold as number);
      const over = price === 8 ? STAFF : {};
      const x = await sell([
        boxes(1, { ...over, qty, boxes: n, pieces, unitsPerBox: null, subtotal: sub }),
      ]);
      await product(x, { unitsPerBox: pack, pricePerUnit: 15 }); // and priced higher since
      await page(x, { other: 2 });
      expect(await split(x)).toEqual([`${qty} ${n}+${pieces} =${sub}`]);
    },
  );

  it("discount, tax and the credit limit follow the kept line, and nothing master saves is refused", async () => {
    // the limit counts every open order of the customer: only this one is left
    await w.prisma.order.updateMany({ where: T, data: { status: "CANCELLED" } });
    const x = await sell([boxes(3)], { discountAmount: 6 });
    state.taxRate = "10";
    await product(x, { pricePerUnit: 100 }); // master bills 300.00 and the limit refuses it
    await customer({ creditLimit: 60 });
    await page(x, { other: 2 });
    const o = await header(x);
    expect([Number(o.subtotal), Number(o.tax), Number(o.total)]).toEqual([46, 4, 44]);
  });

  it.each(["SENT", "PAID"])(
    "the %s invoice of the order keeps the untouched line's amount",
    async (status) => {
      const x = await sell([boxes(3, { ...PROMO, promoFreeUnits: 1 })]);
      await w.inTenant(() => invoices.createInvoiceFromOrder(x.id));
      const inv = await w.prisma.invoice.findFirstOrThrow({ where: { orderId: x.id } });
      await w.prisma.invoice.update({
        where: { id: inv.id },
        data: { status, ...(status === "PAID" ? { paidAt: new Date() } : {}) } as any,
      });
      if (status === "PAID") {
        // as on master: an invoice with payments closes the edit; nothing moves
        await expect(page(x, { other: 2 })).rejects.toMatchObject({ status: 400 });
      } else await page(x, { other: 2 });
      expect(await read(x)).toEqual(["3 @12 free 1 PROMO =24"]);
      const items = await w.prisma.invoiceItem.findMany({
        where: { invoice: { orderId: x.id, status: { not: "VOID" } }, productId: x.p },
      });
      expect(items.reduce((n, i) => n + Number(i.subtotal), 0)).toBe(24);
    },
  );
});
