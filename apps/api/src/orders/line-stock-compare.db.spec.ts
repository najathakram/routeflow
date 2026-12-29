/**
 * W-3345 step 1: the new stock rule beside today's, after real saves on a real database. It only writes to the log, so the
 * stories also end with the stock today's rule gives. One throwaway `qa-*` tenant.
 */
import { describeDb } from "../common/testing/db-spec";
import { buildOrderStockWorld, type OrderStockWorld } from "../inventory/testing/order-stock-world";
import { applyPackIntroduction } from "../products/pack-intro-apply";
import { LineStockCompare } from "./line-stock-compare";
import { stockSaves, type StockSave } from "./line-stock-record";

describeDb("W-3345: the new rule beside today's", () => {
  let w: OrderStockWorld;
  let compare: LineStockCompare;
  let made = 0;
  let saves: Array<{ save: StockSave; at: Date }> = [];
  beforeAll(async () => {
    w = await buildOrderStockWorld("w3345c", "line-stock-compare.db.spec.ts");
    Object.assign(w.orders, { oversellReader: { read: async () => "off" } });
  }, 120_000);
  afterAll(async () => {
    stockSaves.note = undefined;
    await w?.prisma.return.deleteMany({ where: { tenantId: w.tenantId } });
    await w?.cleanup();
  }, 120_000);
  beforeEach(() => {
    compare = new LineStockCompare(w.prisma);
    saves = [];
    stockSaves.note = (save) => void saves.push({ save, at: new Date() });
  });

  /** What the log says about the saves so far; a save on which both agree leaves no line. */
  async function log(on = compare) {
    const lines: any[] = [];
    const keep = (text: string) => void lines.push(JSON.parse(text.slice(text.indexOf("{"))));
    jest.spyOn((on as any).logger, "log").mockImplementation(keep as never);
    jest.spyOn((on as any).logger, "warn").mockImplementation(keep as never);
    for (const { save, at } of saves.splice(0)) await on.compare(save, at);
    return lines;
  }
  const place = async (qty: number, productId?: string) => {
    const p = productId ?? (await w.product(`p${++made}`, 1000));
    const order = await w.inTenant<{ id: string }>(() =>
      w.orders.create({ customerId: w.customerId, items: [{ productId: p, qty }] }, w.jwt, {
        skipAutoMerge: true,
      }),
    );
    const line = await w.prisma.orderItem.findFirstOrThrow({ where: { orderId: order.id } });
    return { p, o: order.id, id: line.id };
  };
  const save = (o: string, items: object[], replaceAll = false) =>
    w.inTenant(() => w.orders.updateOrderItems(o, { items, replaceAll }, w.jwt));
  /** The order as a delivery leaves it. */
  const deliver = async (o: string, id: string, deliveredQty: number) => {
    await w.prisma.orderItem.update({ where: { id }, data: { deliveredQty } });
    await w.prisma.order.update({ where: { id: o }, data: { status: "DELIVERED" } });
  };
  /** The settle an edit of a delivered order runs, without the page's own checks around it. */
  const settle = async (o: string, qtys: Record<string, number>) => {
    const read = () => w.prisma.orderItem.findMany({ where: { orderId: o } });
    const held = await read();
    for (const [id, qty] of Object.entries(qtys))
      await w.prisma.orderItem.update({ where: { id }, data: { qty } });
    const final = await read();
    await w.inTenant(() =>
      w.prisma.$transaction((tx: any) =>
        w.orders.settleStockForEdit(tx, { id: o, status: "DELIVERED" }, held, final, w.jwt),
      ),
    );
  };
  const returned = async (o: string, p: string, id: string, pieces: number, restock = true) => {
    const r = await w.prisma.return.create({
      data: {
        tenantId: w.tenantId,
        orderId: o,
        customerId: w.customerId,
        reason: "DAMAGED",
        status: "RECEIVED",
        items: {
          create: {
            productId: p,
            qty: pieces,
            restock,
            sourceOrderItemId: id,
            tenantId: w.tenantId,
          },
        },
      } as never,
    });
    if (restock) await row(p, "RETURN", pieces, `RET-${r.id.slice(0, 8)}`);
  };
  const row = (productId: string, type: string, quantity: number, reference: string) =>
    w.prisma.stockMovement.create({
      data: { tenantId: w.tenantId, productId, type, quantity, reference } as never,
    });

  it("an open order raised, cut, saved as a new list and cancelled: both agree, nothing is logged", async () => {
    const { p, o, id } = await place(10);
    await save(o, [{ id, productId: p, qty: 12.5 }]);
    expect(await log()).toEqual([]);
    await save(o, [{ id, productId: p, qty: 7 }]);
    expect(await log()).toEqual([]);
    await save(o, [{ productId: p, qty: 9, unitPrice: 5 }], true);
    expect(await log()).toEqual([]);
    await w.inTenant(() =>
      w.orders.changeStatus(o, { status: "CANCELLED", reason: "Test" }, w.jwt),
    );
    expect(await log()).toEqual([]);
    expect(compare.totals).toEqual({ same: 4, differs: 0, notCompared: 0, failed: 0 });
    expect(await w.stockOf(p)).toBe(1000);
  });

  it("delivered 10, cut to 7: today nothing comes back, the rule gives 3; stock stays today's", async () => {
    const { p, o, id } = await place(10);
    await deliver(o, id, 10);
    await settle(o, { [id]: 7 });
    const lines = await log();
    expect(lines).toEqual([
      {
        tenantId: w.tenantId,
        orderId: o,
        status: "DELIVERED",
        productId: p,
        event: "EDIT",
        today: 0,
        rule: -3,
        steps: [["cut", id, 3]],
        why: [["goods", id, 3, 3]],
        totals: { same: 0, differs: 1, notCompared: 0, failed: 0 },
      },
    ]);
    expect(await w.stockOf(p)).toBe(990);
  });

  it.each<[string, (s: { p: string; o: string; id: string }) => Promise<unknown>]>([
    ["partDelivery", ({ o, id }) => deliver(o, id, 4)],
    ["brokenGoods", ({ p, o, id }) => returned(o, p, id, 2, false)],
    ["countedSinceItLeft", ({ p }) => row(p, "ADJUSTMENT", 0, "PRODUCT_COUNT")],
    [
      "returnOnAnotherSale",
      async ({ p }) => {
        const other = await place(5, p);
        await returned(other.o, p, other.id, 2);
      },
    ],
    [
      "oldLine",
      async ({ p, id }) => {
        await w.prisma.orderItem.update({ where: { id }, data: { outPieces: null } });
        await w.prisma.stockMovement.updateMany({
          where: { productId: p, type: "SALE" },
          data: { quantity: -9 },
        });
      },
    ],
  ])("%s: named as not compared, never guessed", async (why, first) => {
    const sale = await place(10);
    await deliver(sale.o, sale.id, 10);
    await first(sale);
    await settle(sale.o, { [sale.id]: 3 });
    expect((await log()).map((l) => l.notCompared)).toEqual([why]);
    expect(compare.totals).toEqual({ same: 0, differs: 0, notCompared: 1, failed: 0 });
  });

  it("an old line whose stock rows prove what it took is compared like any other", async () => {
    const { p, o, id } = await place(10);
    await deliver(o, id, 10);
    await w.prisma.orderItem.update({ where: { id }, data: { outPieces: null, packAtSale: null } });
    await settle(o, { [id]: 7 });
    expect(await log()).toMatchObject([{ today: 0, rule: -3, steps: [["cut", id, 3]] }]);
    expect(await w.stockOf(p)).toBe(990);
  });

  it("sold as 10 singles, then answered Boxes of 12: both sides count in the answer's size", async () => {
    const { p, o, id } = await place(10);
    await deliver(o, id, 10);
    const data: Record<string, unknown> = { unitsPerBox: 12 };
    await w.inTenant(() =>
      w.prisma.tenantTransaction(async (tx: any) => {
        const pack = { from: null, to: 12, reading: "box" as const, data, actorId: null };
        await applyPackIntroduction(tx, { tenantId: w.tenantId, productId: p, ...pack });
        await tx.product.update({ where: { id: p }, data });
      }),
    );
    await settle(o, { [id]: 7 });
    expect(await log()).toMatchObject([{ today: 0, rule: -36, steps: [["cut", id, 36]] }]);
  });

  it("a return, then one save that moves pieces between two lines: marked as the rule's guess", async () => {
    const { p, o, id } = await place(10);
    await save(o, [{ productId: p, qty: 5 }]);
    const b = await w.prisma.orderItem.findFirstOrThrow({ where: { orderId: o, id: { not: id } } });
    await deliver(o, id, 10);
    await deliver(o, b.id, 5);
    await returned(o, p, id, 3);
    await log();
    await settle(o, { [id]: 7, [b.id]: 8 });
    expect((await log()).map((l) => l.guess)).toEqual(["returnThenMovedBetweenLines"]);
  });

  it("a save that was undone, or a line changed again before the look: not compared", async () => {
    const { p, o, id } = await place(10);
    await save(o, [{ id, productId: p, qty: 12 }]);
    await w.prisma.orderItem.update({ where: { id }, data: { outPieces: 10 } });
    expect((await log()).map((l) => l.notCompared)).toEqual(["undoneOrChanged"]);
  });

  it("an error in the comparison is logged and counted, and the save has long gone through", async () => {
    const { p, o, id } = await place(10);
    await save(o, [{ id, productId: p, qty: 12 }]);
    const broken = new LineStockCompare({
      product: { findFirst: () => Promise.reject(new Error("no connection")) },
    } as never);
    expect(await log(broken)).toMatchObject([{ failed: "no connection" }]);
    expect(broken.totals).toEqual({ same: 0, differs: 0, notCompared: 0, failed: 1 });
    expect(await w.stockOf(p)).toBe(988);
  });

  it("the save only queues: nothing is read until later, and a full queue drops the look, not the save", () => {
    jest.useFakeTimers();
    try {
      const look = jest.spyOn(compare, "compare").mockResolvedValue();
      jest.spyOn((compare as any).logger, "log").mockImplementation(() => undefined);
      compare.onModuleInit();
      const one = { order: { id: "o", status: "PENDING" }, held: [], final: [] } as never;
      for (let i = 0; i < 201; i++) stockSaves.note!(one);
      expect(look).not.toHaveBeenCalled();
      expect(compare.totals.notCompared).toBe(1);
      compare.onModuleDestroy();
      expect(stockSaves.note).toBeUndefined();
    } finally {
      jest.useRealTimers();
    }
  });
});
