/**
 * W-3008 (real Postgres, throwaway `qa-*` tenant): a new quantity of a product whose pack has changed opens its own line.
 * The line that was there keeps its money: price, free goods and subtotal. "Buy 2, get 1 free" is on throughout.
 * The number in brackets is what master billed on the same steps.
 */
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { buildOrderStockWorld, type OrderStockWorld } from "../inventory/testing/order-stock-world";
import { recomputeOrderFromInvoices } from "../invoices/order-backsync";
import { markOwnPack, recordPackChange } from "../products/pack-history";
import {
  foldMergeItems,
  normalizeBareIncomingSellingUnits,
  normalizeBoxUnawareSnapshots,
} from "./merge-items";

const BOGO = { id: "b", type: "BUY_N_GET_M", value: 1, minQty: 2, scope: "ALL" };

describeDb("W-3008: the older line's money never moves when the new size gets its own line", () => {
  let w: OrderStockWorld;
  let buyer: any;
  let driver: any;
  let driverId: string;
  let seq = 0;
  const T = () => ({ tenantId: w.tenantId });

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    w = await buildOrderStockWorld("packtwo", "pack-history-two-lines.db.spec.ts");
    (w.orders as any).promotionsService = { activeForCatalog: async () => [BOGO] };
    const { userId } = await w.prisma.customer.findUniqueOrThrow({ where: { id: w.customerId } });
    buyer = { ...w.jwt, sub: userId, role: "CUSTOMER" };
    const user = await w.prisma.user.create({
      data: {
        ...T(),
        email: `d-${w.slug}@example.invalid`,
        username: `d-${w.slug}`,
        role: "DRIVER",
      },
    });
    driverId = (await w.prisma.driver.create({ data: { ...T(), userId: user.id } })).id;
    driver = { ...w.jwt, sub: user.id, username: user.username, role: "DRIVER" };
  }, 120_000);
  afterAll(async () => {
    await w?.cleanup();
  }, 120_000);
  beforeEach(() =>
    // a merge takes every pending order of the customer
    w.prisma.order.updateMany({
      where: { customerId: w.customerId, status: "PENDING" },
      data: { status: "CANCELLED" },
    }),
  );

  type Row = {
    qty: number;
    boxes?: number;
    pieces?: number;
    unitsPerBox?: number;
    unitPrice: number;
    promoFreeUnits?: number;
    subtotal: number;
  };
  const product = async (
    pack: number | null,
    price: number,
    more: Record<string, unknown> = {},
  ) => {
    const id = await w.product(`pt-${++seq}`, 1000);
    await w.prisma.product.update({
      where: { id },
      data: { unitsPerBox: pack, pricePerUnit: price, ...more } as any,
    });
    return id;
  };
  const setPack = (id: string, to: number | null, price: number) =>
    w.inTenant(() =>
      w.prisma.tenantTransaction(async (tx: any) => {
        await recordPackChange(tx, { tenantId: w.tenantId, productId: id, to });
        await tx.product.update({ where: { id }, data: { unitsPerBox: to, pricePerUnit: price } });
      }),
    );
  const sell = async (productId: string, row: Row, more: Record<string, unknown> = {}) => {
    const o = await w.prisma.order.create({
      data: {
        ...T(),
        customerId: w.customerId,
        orderNumber: `ORD-PT-${w.slug}-${++seq}`,
        status: "DRAFT",
        subtotal: row.subtotal,
        tax: 0,
        total: row.subtotal,
        lineItems: { create: [{ ...T(), productId, ...row, ...more }] },
      } as any,
    });
    await w.inTenant(() => w.orders.changeStatus(o.id, { status: "PENDING" }, w.jwt));
    return o;
  };
  const lines = (o: { id: string }) =>
    w.prisma.orderItem.findMany({
      where: { orderId: o.id, status: { not: "CANCELLED" } },
      orderBy: [{ createdAt: "asc" }, { position: "asc" }],
    });
  /** Each line as [quantity, price, free, subtotal], the oldest first. */
  const bill = async (o: { id: string }) =>
    (await lines(o)).map((l) => [
      Number(l.qty),
      Number(l.unitPrice),
      Number(l.promoFreeUnits ?? 0),
      Number(l.subtotal),
    ]);
  const subtotal = async (o: { id: string }) =>
    Number((await w.prisma.order.findUniqueOrThrow({ where: { id: o.id } })).subtotal);

  /** The controllers' fold into an open order: a staff scan, or the customer's cart. */
  const fold = (
    o: { id: string },
    productId: string,
    item: { qty: number; boxes?: number; pieces?: number },
    who: "staff" | "customer" = "staff",
  ) =>
    w.inTenant(async () => {
      const now = await w.prisma.order.findUniqueOrThrow({
        where: { id: o.id },
        include: { lineItems: true },
      });
      const live = await w.orders.liveUnitsPerBoxByProduct([
        productId,
        ...now.lineItems.map((l) => l.productId as string),
      ]);
      await markOwnPack((w.prisma as any).forTenant(), now.lineItems, live);
      let incoming: any[] = [{ productId, ...item }];
      let stored: any[] = now.lineItems;
      if (who === "customer") {
        incoming = normalizeBareIncomingSellingUnits(incoming, stored, live);
        stored = normalizeBoxUnawareSnapshots(
          stored,
          incoming.some((i) => i.boxes != null || i.pieces != null) ? live : new Map(),
        );
      }
      const { items } = foldMergeItems(stored, incoming, {
        liveUnitsPerBoxByProductId: live,
        liveTrioByProductId: await w.orders.liveTrioByProduct([productId]),
        bare: who === "staff" ? "pieces" : "sellingUnits",
      });
      return who === "staff"
        ? w.orders.updateOrderItems(o.id, { items, replaceAll: true }, w.jwt, {
            isCreateMerge: true,
          })
        : w.orders.updateOrderItems(o.id, { items }, buyer, {});
    });
  /** On the driver's run, as every order they may change is. */
  const onRun = async (o: { id: string }) => {
    const route = await w.prisma.route.create({ data: { ...T(), name: `r${++seq}` } });
    const stop = await w.prisma.routeStop.create({
      data: { ...T(), routeId: route.id, stopNumber: 1, customerId: w.customerId },
    });
    const run = await w.prisma.routeRun.create({
      data: {
        ...T(),
        routeId: route.id,
        scheduledDate: new Date(),
        status: "IN_PROGRESS",
        driverId,
      },
    });
    const runStop = await w.prisma.routeRunStop.create({
      data: {
        ...T(),
        routeRunId: run.id,
        routeStopId: stop.id,
        stopNumber: 1,
        status: "PENDING",
      },
    });
    await w.prisma.order.update({
      where: { id: o.id },
      data: { routeRunId: run.id, routeRunStopId: runStop.id },
    });
    return runStop.id;
  };
  const atDoor = async (o: { id: string }, type: string, payload: any) => {
    const routeRunStopId = await onRun(o);
    const cr = await w.prisma.changeRequest.create({
      data: {
        ...T(),
        orderId: o.id,
        productId: payload.productId ?? null,
        orderItemId: payload.orderItemId ?? null,
        routeRunStopId,
        type,
        requestedByRole: "DRIVER",
        payload,
      } as any,
    });
    return w.inTenant(() => w.orders.approveChangeRequestAtStop(cr.id, driver));
  };
  /** The office's full list, or the driver's, with nothing changed but what `change` says. */
  const fullList = async (
    o: { id: string },
    who: any,
    change: (l: any, i: number) => object = () => ({}),
  ) => {
    const items = (await lines(o)).map((l, i) => ({
      id: l.id,
      productId: l.productId,
      qty: Number(l.qty),
      ...(l.boxes != null ? { boxes: l.boxes, pieces: l.pieces } : {}),
      ...(who === w.jwt ? { unitPrice: Number(l.unitPrice) } : {}),
      ...change(l, i),
    }));
    return w.inTenant(() => w.orders.updateOrderItems(o.id, { items, replaceAll: true }, who));
  };

  describe("a customer's tab from before the lists named their lines, after the cart added the new size", () => {
    const setUp = async () => {
      const p = await product(24, 60);
      const o = await sell(p, { qty: 2, unitPrice: 60, subtotal: 120 });
      await setPack(p, null, 5);
      await fold(o, p, { qty: 1 }, "customer");
      expect(await bill(o)).toEqual([
        [2, 5, 0, 10],
        [1, 5, 0, 5],
      ]);
      return { p, o };
    };
    const send = (o: { id: string }, p: string, qtys: number[], who: any, more = {}, opts?: any) =>
      w.inTenant(() =>
        w.orders.updateOrderItems(
          o.id,
          { items: qtys.map((qty) => ({ productId: p, qty })), ...more },
          who,
          opts,
        ),
      );

    it.each([
      [
        "both rows, one more single",
        [2, 2],
        [
          [2, 5, 0, 10],
          [2, 5, 0, 10],
        ],
        950,
      ],
      ["loaded before the cart: only the old row", [2], [[2, 5, 0, 10]], 952],
    ])(
      "%s: saved as on master, each at its own size",
      async (_, qtys, billed, shelf) => {
        const { p, o } = await setUp();
        await send(o, p, qtys, buyer, {}, { buyerLineIds: true });
        expect([await bill(o), await w.stockOf(p)]).toEqual([billed, shelf]);
        await w.inTenant(() => w.orders.changeStatus(o.id, { status: "CANCELLED" }, w.jwt));
        expect(await w.stockOf(p)).toBe(1000);
      },
      60_000,
    );

    it("an office list that names no line, which no page sends, is refused and writes nothing", async () => {
      const { p, o } = await setUp();
      await expect(send(o, p, [2, 1], w.jwt, { replaceAll: true })).rejects.toMatchObject({
        response: { code: "ORDER_EDIT_NEEDS_LINE_IDS" },
      });
      expect([(await bill(o)).length, await w.stockOf(p)]).toEqual([2, 951]);
    }, 60_000);
  });

  describe("a scan into the open order", () => {
    it("another product: only the line whose pack changed keeps its price, the rest are priced again as before", async () => {
      const [changed, same, scanned] = [
        await product(null, 5),
        await product(null, 5),
        await product(null, 1),
      ];
      const o = await sell(changed, { qty: 4, unitPrice: 5, subtotal: 20 });
      await w.prisma.orderItem.create({
        data: {
          ...T(),
          orderId: o.id,
          productId: same,
          qty: 4,
          unitPrice: 5,
          subtotal: 20,
          position: 1,
        },
      } as any);
      await setPack(changed, 24, 100);
      await w.prisma.product.update({ where: { id: same }, data: { pricePerUnit: 6 } });
      await fold(o, scanned, { qty: 1 });
      const priced = (await lines(o)).map((l) => [
        l.productId,
        Number(l.unitPrice),
        Number(l.subtotal),
      ]);
      expect(new Set(priced.map(String))).toEqual(
        new Set(
          [
            [changed, 5, 20],
            [same, 6, 24],
            [scanned, 1, 1],
          ].map(String),
        ),
      );
    }, 60_000);

    const one: Row = { qty: 4, unitPrice: 5, promoFreeUnits: 1, subtotal: 15 };
    const agreed: Row = { ...one, unitPrice: 4, subtotal: 12 };
    it.each<[string, number | null, number | null, Row, any, number[][]]>([
      [
        "4 singles, now 24, a loose piece [15.21]",
        null,
        24,
        one,
        { qty: 1 },
        [
          [4, 5, 1, 15],
          [1, 5, 0, 0.21],
        ],
      ],
      [
        "4 singles, now 24, a box",
        null,
        24,
        one,
        { qty: 24, boxes: 1, pieces: 0 },
        [
          [4, 5, 1, 15],
          [24, 5, 0, 5],
        ],
      ],
      [
        "4 packs of 12, now 24, a box",
        12,
        24,
        one,
        { qty: 24, boxes: 1, pieces: 0 },
        [
          [4, 5, 1, 15],
          [24, 5, 0, 5],
        ],
      ],
      [
        "4 packs of 12, cleared, a single",
        12,
        null,
        one,
        { qty: 1 },
        [
          [4, 5, 1, 15],
          [1, 5, 0, 5],
        ],
      ],
      [
        "4 singles agreed at 4.00, a loose piece",
        null,
        24,
        agreed,
        { qty: 1 },
        [
          [4, 4, 1, 12],
          [1, 5, 0, 0.21],
        ],
      ],
      [
        "4 singles agreed at 4.00 with nothing free, a loose piece",
        null,
        24,
        { qty: 4, unitPrice: 4, subtotal: 16 },
        { qty: 1 },
        [
          [4, 4, 0, 16],
          [1, 5, 0, 0.21],
        ],
      ],
    ])(
      "%s, then a full save by the office",
      async (_name, from, to, row, item, expected) => {
        const p = await product(from, 5);
        const o = await sell(p, row);
        await setPack(p, to, 5);
        await fold(o, p, item);
        expect(await bill(o)).toEqual(expected);
        await fullList(o, w.jwt);
        expect(await bill(o)).toEqual(expected);
        expect(await subtotal(o)).toBe(Number((expected[0][3] + expected[1][3]).toFixed(2)));
      },
      60_000,
    );

    it("with a tax per piece: the free goods stay, and so does the older line's tax", async () => {
      const cat = await w.prisma.trackedCategory.create({
        data: { ...T(), name: `Deposit ${w.slug}`, taxType: "EXCISE_PER_UNIT", rate: 0.1 } as any,
      });
      const trio = {
        trackedCategoryId: cat.id,
        categoryTaxType: "EXCISE_PER_UNIT",
        categoryTaxRate: 0.1,
        categoryPriceIncludesTax: false,
      };
      const p = await product(null, 5, { trackedCategoryId: cat.id });
      const o = await sell(p, one, trio);
      await setPack(p, 24, 5);
      await fullList(o, w.jwt);
      const before = Number((await lines(o))[0].categoryTaxAmount);
      await fold(o, p, { qty: 1 });
      expect(await bill(o)).toEqual([
        [4, 5, 1, 15],
        [1, 5, 0, 0.21],
      ]);
      expect(Number((await lines(o))[0].categoryTaxAmount)).toBe(before);
      await w.prisma.orderItem.updateMany({
        where: { productId: p },
        data: { trackedCategoryId: null },
      });
      await w.prisma.product.update({ where: { id: p }, data: { trackedCategoryId: null } });
      await w.prisma.trackedCategory.delete({ where: { id: cat.id } });
    }, 60_000);

    it("the pack comes with its own price: 4 singles at 5.00 stay 20.00, not 400.00", async () => {
      const p = await product(null, 5);
      const o = await sell(p, { qty: 4, unitPrice: 5, subtotal: 20 });
      await setPack(p, 24, 100);
      await fold(o, p, { qty: 24, boxes: 1, pieces: 0 });
      expect(await bill(o)).toEqual([
        [4, 5, 0, 20],
        [24, 100, 0, 100],
      ]);
    }, 60_000);
  });

  describe("a count of 2 with 0 boxes and 0 pieces beside a line of another size (W-3100)", () => {
    const split = { qty: 2, boxes: 0, pieces: 0 };
    const doors: Record<string, (o: { id: string }, p: string) => Promise<unknown>> = {
      "staff scan": (o, p) => fold(o, p, split),
      cart: (o, p) => fold(o, p, split, "customer"),
      "at the stop": (o, p) => atDoor(o, "ADD_ITEM", { productId: p, ...split }),
    };
    it.each(Object.keys(doors))(
      "%s: refused at a pack of 24, 2 singles with the pack emptied",
      async (door) => {
        const p = await product(null, 5);
        const o = await sell(p, { qty: 4, unitPrice: 5, subtotal: 20 });
        await setPack(p, 24, 60);
        await expect(doors[door](o, p)).rejects.toMatchObject({ status: 409 });
        expect(await bill(o)).toEqual([[4, 5, 0, 20]]);
        const q = await product(24, 60);
        const old = await sell(q, { qty: 2, unitPrice: 60, subtotal: 120 });
        await setPack(q, null, 60);
        await doors[door](old, q);
        expect(await bill(old)).toEqual([
          [2, 60, 0, 120],
          [2, 60, 0, 120],
        ]);
        expect(await w.stockOf(q)).toBe(1000 - 48 - 2);
      },
      60_000,
    );
  });

  it("an add at the stop of 0 pieces and no boxes, beside a line of another size: refused, no empty line", async () => {
    const p = await product(null, 5);
    const o = await sell(p, { qty: 4, unitPrice: 5, subtotal: 20 });
    await setPack(p, 24, 60);
    const add = { productId: p, qty: 2, pieces: 0 };
    await expect(atDoor(o, "ADD_ITEM", add)).rejects.toMatchObject({ status: 409 });
    expect(await bill(o)).toEqual([[4, 5, 0, 20]]);
  }, 60_000);

  describe("3 packs added in steps earn what 3 at once earn, and never cost more than on master", () => {
    const BREAK = { id: "q", type: "QTY_BREAK", value: 10, minQty: 72, scope: "ALL" };
    const doors: Record<string, (o: { id: string }, p: string, n: number) => Promise<unknown>> = {
      scan: (o, p, n) => fold(o, p, { qty: 24 * n, boxes: n, pieces: 0 }),
      door: (o, p, n) => atDoor(o, "ADD_ITEM", { productId: p, qty: n }),
      office: async (o, p, n) => {
        const own = (await lines(o)).find((l) => l.unitsPerBox === 24);
        const boxes = Number(own?.boxes ?? 0) + n;
        const item = own
          ? { id: own.id, action: "UPDATE", boxes, pieces: 0 }
          : { action: "ADD", productId: p, qty: 24 * n, boxes, pieces: 0 };
        return w.inTenant(() => w.orders.updateOrderItems(o.id, { items: [item] } as any, w.jwt));
      },
    };
    const added = async (door: string, promo: object, free: number, steps: number[]) => {
      const p = await product(null, 5);
      const o = await sell(p, {
        qty: 4,
        unitPrice: 5,
        ...(free ? { promoFreeUnits: free } : {}),
        subtotal: 20 - 5 * free,
      });
      await setPack(p, 24, 5);
      (w.orders as any).promotionsService = { activeForCatalog: async () => [promo] };
      try {
        for (const n of steps) await doors[door](o, p, n);
        return await bill(o);
      } finally {
        (w.orders as any).promotionsService = { activeForCatalog: async () => [BOGO] };
      }
    };
    const ways = [[3], [2, 1], [1, 1, 1]];

    it.each(Object.keys(doors))(
      "%s: 1 of the 4 old singles was free, so 1 of the 3 packs is [25.00]",
      async (door) => {
        for (const steps of ways)
          expect([steps, await added(door, BOGO, 1, steps)]).toEqual([
            steps,
            [
              [4, 5, 1, 15],
              [72, 5, 1, 10],
            ],
          ]);
      },
      120_000,
    );

    // As an ordinary line: a door add of 3 is priced as 3, a line that grows keeps the price it has.
    it.each<[string, object, number, number[], number]>([
      ["door", BOGO, 0, [30, 35, 35], 35],
      ["door", BREAK, 1, [28.5, 30, 30], 30],
      ["scan", BOGO, 0, [35, 35, 35], 35],
      ["scan", BREAK, 1, [30, 30, 30], 30],
      ["office", BREAK, 1, [30, 30, 30], 30],
    ])(
      "%s with %j, %i free before: 3, 2 then 1, one by one",
      async (door, promo, free, totals, master) => {
        const got: number[] = [];
        for (const steps of ways)
          got.push((await added(door, promo, free, steps)).reduce((n, l) => n + l[3], 0));
        expect(got).toEqual(totals);
        expect(Math.max(...got)).toBeLessThanOrEqual(master);
      },
      120_000,
    );
  });

  describe("two orders merged: 4 singles at 4.00 with 1 free, and packs of 24 at 60.00", () => {
    const merged = async (packs: number, free: number) => {
      const p = await product(null, 4);
      const a = await sell(p, { qty: 4, unitPrice: 4, promoFreeUnits: 1, subtotal: 12 });
      await setPack(p, 24, 60);
      const b = await sell(p, {
        qty: packs * 24,
        boxes: packs,
        pieces: 0,
        unitsPerBox: 24,
        unitPrice: 60,
        ...(free ? { promoFreeUnits: free } : {}),
        subtotal: (packs - free) * 60,
      });
      await w.inTenant(() => w.orders.mergeAllPendingForCustomer(w.customerId));
      return w.prisma.order.findFirstOrThrow({
        where: { id: { in: [a.id, b.id] }, status: "PENDING" },
      });
    };
    const OLD = [4, 4, 1, 12];

    it.each([
      ["2 packs [240.00]", 2, 0, 132],
      ["3 packs, 1 free", 3, 1, 132],
    ])(
      "%s",
      async (_name, packs, free, total) => {
        const o = await merged(packs, free);
        expect(await bill(o)).toEqual([OLD, [packs * 24, 60, free, (packs - free) * 60]]);
        expect(await subtotal(o)).toBe(total);
      },
      60_000,
    );

    const change: Record<string, (o: { id: string }, l: any, more: any) => Promise<unknown>> = {
      office: (o, l, more) =>
        w.inTenant(() =>
          w.orders.updateOrderItems(o.id, { items: [{ id: l.id, ...more }] }, w.jwt),
        ),
      driver: async (o, l, more) => {
        await onRun(o);
        return fullList(o, driver, (x) => (x.id === l.id ? more : {}));
      },
      "at the door": (o, l, more) =>
        atDoor(o, "CHANGE_QTY", { orderItemId: l.id, productId: l.productId, newQty: more.qty }),
    };
    it.each(Object.keys(change))(
      "a quantity changed by the %s moves only its own line",
      async (who) => {
        const o = await merged(2, 0);
        const [old] = await lines(o);
        await change[who](o, old, { qty: 5 });
        expect(await bill(o)).toEqual([
          [5, 4, 1, 16],
          [48, 60, 0, 120],
        ]);
        const packs = (await lines(o))[1];
        await change[who](
          o,
          packs,
          who === "at the door" ? { qty: 72 } : { qty: 72, boxes: 3, pieces: 0 },
        );
        expect((await bill(o))[0]).toEqual([5, 4, 1, 16]);
        expect((await bill(o))[1].slice(0, 2)).toEqual([72, 60]);
      },
      60_000,
    );
  });

  it.each([
    ["the customer's cart", (o: any, p: string) => fold(o, p, { qty: 1 }, "customer")],
    ["at the door", (o: any, p: string) => atDoor(o, "ADD_ITEM", { productId: p, qty: 24 })],
    [
      "the office's order page",
      (o: any, productId: string) =>
        w.inTenant(() =>
          w.orders.updateOrderItems(
            o.id,
            { items: [{ productId, qty: 24, boxes: 1, pieces: 0 }] },
            w.jwt,
          ),
        ),
    ],
  ])(
    "%s adds the new size: the older line keeps its free goods",
    async (_name, add) => {
      const p = await product(null, 5);
      const o = await sell(p, { qty: 5, unitPrice: 5, promoFreeUnits: 1, subtotal: 20 });
      await setPack(p, 24, 5);
      await add(o, p);
      expect((await bill(o))[0]).toEqual([5, 5, 1, 20]);
      expect(await lines(o)).toHaveLength(2);
    },
    60_000,
  );

  describe("a new line on a delivered order's draft invoice", () => {
    const wroteBack = async (from: number | null, to: number | null, linked: boolean) => {
      const p = await product(from, 5);
      const o = await sell(p, { qty: from ? 2 : 4, unitPrice: 5, subtotal: from ? 10 : 20 });
      const [old] = await lines(o);
      await setPack(p, to, 5);
      const base = { ...T(), productId: p, description: "x", unitPrice: 5 };
      const invoice = await w.prisma.invoice.create({
        data: {
          ...T(),
          customerId: w.customerId,
          orderId: o.id,
          invoiceNumber: `INV-PT-${w.slug}-${++seq}`,
          status: "DRAFT",
          issueDate: new Date(),
          dueDate: new Date(),
          subtotal: 0,
          total: 0,
          items: {
            create: linked
              ? [
                  { ...base, orderItemId: old.id, qty: old.qty, subtotal: old.subtotal },
                  to
                    ? { ...base, qty: to, boxes: 1, pieces: 0, unitsPerBox: to, subtotal: 5 }
                    : { ...base, qty: 1, subtotal: 5 },
                ]
              : [{ ...base, qty: old.qty, subtotal: old.subtotal }],
          },
        } as any,
      });
      const deps: any = {
        prisma: w.prisma,
        logger: { warn() {}, log() {}, error() {} },
        featureConfig: { getEffectiveMode: async () => "off" },
      };
      await w.inTenant(() =>
        w.prisma.tenantTransaction((tx: any) =>
          recomputeOrderFromInvoices(deps, o.id, tx, w.jwt.sub),
        ),
      );
      await w.prisma.invoice.delete({ where: { id: invoice.id } });
      return { o, shelf: (await w.stockOf(p)) - 1000 };
    };
    it.each([
      ["2 packs of 24, cleared, 1 single added", 24, null, [2, 1], -49],
      ["4 singles, now 24, 1 case added", null, 24, [4, 24], -28],
    ])(
      "%s: its own order line",
      async (_name, from, to, qtys, shelf) => {
        const r = await wroteBack(from, to, true);
        expect((await lines(r.o)).map((l) => Number(l.qty))).toEqual(qtys);
        expect(r.shelf).toBe(shelf);
      },
      60_000,
    );

    it("an older bill with no link still finds its order line", async () => {
      const r = await wroteBack(24, null, false);
      expect((await lines(r.o)).map((l) => Number(l.qty))).toEqual([2]);
      expect(r.shelf).toBe(-48);
    }, 60_000);
  });
});
