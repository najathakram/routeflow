/**
 * W-3345: every order line knows its own stock. `outPieces` is what really left the shelf for it and `packAtSale` the pack it
 * left in, both written in the transaction of the SALE rows. Nothing reads them yet, so no shelf figure here is new.
 * Real OrdersService, real Postgres, one throwaway `qa-*` tenant. The page doors, the bill, the drivers and random presses are
 * in inventory/stock-today.db.spec.ts; standing orders and the door in their own specs.
 */
import { describeDb } from "../common/testing/db-spec";
import { buildOrderStockWorld, type OrderStockWorld } from "../inventory/testing/order-stock-world";
import { expectLedgerConsistent } from "../inventory/testing/ledger-consistency";

describeDb("W-3345: a line's own stock", () => {
  let w: OrderStockWorld;
  beforeAll(async () => {
    w = await buildOrderStockWorld("w3345", "line-stock-record.db.spec.ts");
    Object.assign(w.orders, { oversellReader: { read: async () => "off" } });
  }, 120_000);
  afterAll(async () => {
    await w?.cleanup();
  }, 120_000);

  const product = async (pack: number | null = null) => {
    const id = await w.product("p", 1000);
    if (pack) await repack(id, pack);
    return id;
  };
  const repack = (id: string, unitsPerBox: number) =>
    w.prisma.product.update({ where: { id }, data: { unitsPerBox } });
  const place = async (items: object[], extra: object = {}, skipAutoMerge = true) =>
    (
      await w.inTenant(() =>
        w.orders.create({ customerId: w.customerId, items, ...extra }, w.jwt, { skipAutoMerge }),
      )
    ).id as string;
  const save = (orderId: string, items: object[], replaceAll = false, user: any = w.jwt) =>
    w.inTenant(() => w.orders.updateOrderItems(orderId, { items, replaceAll }, user));
  const status = (orderId: string, to: string) =>
    w.inTenant(() => w.orders.changeStatus(orderId, { status: to, reason: "Test" }, w.jwt));
  /** A plain line as a page without a box split stores it: `qty` is a number of packs. */
  const asPacks = async (orderId: string, qty: number) =>
    w.prisma.orderItem.updateMany({
      where: { orderId },
      data: { qty, boxes: null, pieces: null, unitsPerBox: null },
    });

  /** [outPieces, packAtSale] of each line, first sold first. */
  const own = async (orderId: string) =>
    (
      await w.prisma.orderItem.findMany({
        where: { orderId },
        orderBy: [{ position: "asc" }, { createdAt: "asc" }],
      })
    ).map((l) => [l.outPieces == null ? null : Number(l.outPieces), l.packAtSale]);
  /** The lines of the product add up to its SALE rows, and the shelf to all its rows. */
  const addsUp = async (productId: string) => {
    const lines = await w.prisma.orderItem.findMany({ where: { productId } });
    const rows = await w.prisma.stockMovement.findMany({ where: { productId, type: "SALE" } });
    expect(lines.reduce((s, l) => s + Number(l.outPieces), 0)).toBeCloseTo(
      -rows.reduce((s, r) => s + Number(r.quantity), 0),
      3,
    );
    await expectLedgerConsistent(w.tenantId, [productId]);
  };

  it.each<[string, number | null, object, [number, number]]>([
    ["no pack", null, { qty: 10 }, [10, 1]],
    ["decimals", null, { qty: 2.375 }, [2.375, 1]],
    ["2 boxes of 12 and 3", 12, { boxes: 2, pieces: 3, qty: 27 }, [27, 12]],
  ])("a new order, %s", async (_name, pack, item, out) => {
    const p = await product(pack);
    const o = await place([{ productId: p, ...item }]);
    expect(await own(o)).toEqual([out]);
    await addsUp(p);
  });

  it("a draft has nothing out until it is placed, and nothing again when set back", async () => {
    const p = await product(12);
    const o = await place([{ productId: p, boxes: 1, pieces: 0, qty: 12 }], { status: "DRAFT" });
    expect(await own(o)).toEqual([[null, null]]);
    await status(o, "PENDING");
    expect(await own(o)).toEqual([[12, 12]]);
    await status(o, "DRAFT");
    expect(await own(o)).toEqual([[0, 12]]);
    await status(o, "PENDING");
    expect(await own(o)).toEqual([[12, 12]]);
    await addsUp(p);
  });

  it("up, down, one more line, one taken off, cancelled, reopened", async () => {
    const [p, q] = [await product(), await product()];
    const o = await place([{ productId: p, qty: 10 }]);
    const [{ id }] = await w.prisma.orderItem.findMany({ where: { orderId: o } });
    await save(o, [{ id, productId: p, qty: 12.5 }]);
    await save(o, [
      { id, productId: p, qty: 7 },
      { productId: q, qty: 4 },
    ]);
    expect(await own(o)).toEqual([
      [7, 1],
      [4, 1],
    ]);
    await status(o, "CANCELLED");
    expect(await own(o)).toEqual([
      [0, 1],
      [0, 1],
    ]);
    await w.inTenant(() => w.orders.reopenOrder(o));
    expect(await own(o)).toEqual([
      [7, 1],
      [4, 1],
    ]);
    await addsUp(p);
    await addsUp(q);
  });

  it("one line gives what the other takes: the shelf stands still, both lines change", async () => {
    const p = await product();
    const o = await place([{ productId: p, qty: 10 }]);
    await save(o, [{ productId: p, qty: 5 }]);
    const [a, b] = await w.prisma.orderItem.findMany({
      where: { orderId: o },
      orderBy: { qty: "desc" },
    });
    await save(o, [
      { id: a.id, productId: p, qty: 7 },
      { id: b.id, productId: p, qty: 8 },
    ]);
    expect((await own(o)).map(([n]) => n)).toEqual([7, 8]);
    expect(await w.stockOf(p)).toBe(985);
    await addsUp(p);
  });

  it("another product picked on a line: the old goods come off it, the new ones go on in their own pack", async () => {
    const [p, q] = [await product(12), await product(6)];
    const o = await place([{ productId: p, boxes: 1, pieces: 0, qty: 12 }]);
    const [{ id }] = await w.prisma.orderItem.findMany({ where: { orderId: o } });
    await save(o, [{ id, substituteProductId: q, boxes: 3, pieces: 0, qty: 18 }]);
    expect(await own(o)).toEqual([[1000 - (await w.stockOf(q)), 6]]);
    expect(await w.stockOf(p)).toBe(1000);
  });

  describe("a list saved as new lines", () => {
    /** 10 packs sold at 12, and the pack becomes 24. */
    async function tenPacks() {
      const p = await product(12);
      const o = await place([{ productId: p, boxes: 10, pieces: 0, qty: 120 }]);
      await asPacks(o, 10);
      await repack(p, 24);
      return { p, o };
    }

    it("the same list again keeps the 120 pieces and the pack of 12", async () => {
      const { p, o } = await tenPacks();
      const before = await w.stockOf(p);
      await save(o, [{ productId: p, qty: 10, unitPrice: 5 }], true);
      const moved = before - (await w.stockOf(p));
      expect(await own(o)).toEqual([[120 + moved, 12]]);
      await addsUp(p);
    });

    it("split over two lines, each has its own; taken off and sent as another product, the new one starts its own", async () => {
      const [p, q] = [await product(), await product()];
      const o = await place([{ productId: p, qty: 10 }]);
      await save(
        o,
        [
          { productId: p, qty: 6, unitPrice: 5 },
          { productId: p, qty: 9, unitPrice: 4 },
        ],
        true,
      );
      expect((await own(o)).map(([n]) => n)).toEqual([6, 9]);
      await addsUp(p);
      await save(o, [{ productId: q, qty: 3, unitPrice: 5 }], true);
      expect(await own(o)).toEqual([[3, 1]]);
      await addsUp(p);
      await addsUp(q);
    });

    it("a customer's own list", async () => {
      const p = await product();
      const o = await place([{ productId: p, qty: 10 }]);
      await save(o, [{ productId: p, qty: 14 }], false, { ...w.jwt, role: "CUSTOMER" });
      expect(await own(o)).toEqual([[14, 1]]);
      await addsUp(p);
    });
  });

  describe("lines sold before the release", () => {
    const old = async (qty: number, lines = 1) => {
      const p = await product();
      const { order, items } = await w.bookOrder({
        status: "PENDING",
        lines: Array.from({ length: lines }, () => ({ productId: p, qty })),
      });
      return { p, o: order.id as string, items };
    };

    it("stay empty when changed, sent again as a list, or cancelled; the shelf moves as before", async () => {
      const { p, o, items } = await old(10);
      await save(o, [{ id: items[0].id, productId: p, qty: 12 }]);
      expect(await own(o)).toEqual([[null, null]]);
      await save(o, [{ productId: p, qty: 9, unitPrice: 5 }], true);
      expect(await own(o)).toEqual([[null, null]]);
      expect(await w.stockOf(p)).toBe(991);
      await status(o, "CANCELLED");
      expect(await own(o)).toEqual([[null, null]]);
      expect(await w.stockOf(p)).toBe(1000);
    });

    it("start their own once nothing of them can be out: cancelled, then reopened", async () => {
      const { p, o } = await old(10);
      await status(o, "CANCELLED");
      await w.inTenant(() => w.orders.reopenOrder(o));
      expect(await own(o)).toEqual([[10, 1]]);
      expect(await w.stockOf(p)).toBe(990);
    });

    it("a new line beside an old one knows its own", async () => {
      const { p, o } = await old(10);
      await save(o, [{ productId: p, qty: 4 }]);
      expect(await own(o)).toEqual(
        expect.arrayContaining([
          [null, null],
          [4, 1],
        ]),
      );
    });
  });

  describe("two orders of one customer merged", () => {
    const merged = async (hand: boolean) => {
      await w.inTenant(() =>
        hand
          ? w.orders.forceConsolidateCustomer(w.customerId)
          : w.orders.mergeAllPendingForCustomer(w.customerId),
      );
      return w.prisma.orderItem.findMany({
        where: { tenantId: w.tenantId, order: { status: "PENDING", skipAutoMerge: false } },
      });
    };
    beforeEach(async () => {
      // Only this test's two orders are open for the merge.
      await w.prisma.order.updateMany({
        where: { tenantId: w.tenantId },
        data: { status: "CONFIRMED", skipAutoMerge: true },
      });
    });

    it.each([false, true])("the pieces add up (by hand: %s)", async (hand) => {
      const [p, q] = [await product(12), await product()];
      await place([{ productId: p, boxes: 1, pieces: 0, qty: 12 }], {}, false);
      await place(
        [
          { productId: p, boxes: 2, pieces: 3, qty: 27 },
          { productId: q, qty: 4 },
        ],
        {},
        false,
      );
      const lines = await merged(hand);
      const of = (id: string) =>
        lines
          .filter((l) => l.productId === id)
          .map((l) => [Number(l.qty), Number(l.outPieces), l.packAtSale]);
      expect(of(p)).toEqual([[39, 39, 12]]);
      expect(of(q)).toEqual([[4, 4, 1]]);
      await addsUp(p);
      await addsUp(q);
    });

    it("with a line sold before the release the sum is not known", async () => {
      const p = await product();
      const first = await place([{ productId: p, qty: 10 }], {}, false);
      await w.prisma.orderItem.updateMany({
        where: { orderId: first },
        data: { outPieces: null, packAtSale: null },
      });
      await place([{ productId: p, qty: 5 }], {}, false);
      const [line] = await merged(false);
      expect([Number(line.qty), line.outPieces, line.packAtSale]).toEqual([15, null, null]);
    });
  });
});
