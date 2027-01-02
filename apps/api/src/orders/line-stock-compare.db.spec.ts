/**
 * W-3345 step 1: the new stock rule beside today's, after real saves on a real database. It only writes to the log, so the
 * stories also end with the stock today's rule gives. One throwaway `qa-*` tenant.
 */
jest.mock("../common/test-tenant-slug", () => ({ isTestTenantSlug: jest.fn(() => false) }));
import { isTestTenantSlug } from "../common/test-tenant-slug";
import { describeDb } from "../common/testing/db-spec";
import { afterCommit } from "../prisma/prisma.service";
import { buildOrderStockWorld, type OrderStockWorld } from "../inventory/testing/order-stock-world";
import { releaseLiveOrderStockInTx } from "../customers/customer-delete-stock";
import { applyPackIntroduction } from "../products/pack-intro-apply";
import { LineStockCompare, stockRuleDay } from "./line-stock-compare";
import { goodsKept, markGoodsKept, stockSaves, type StockSave } from "./line-stock-record";
import { orderStockReference } from "./order-stock";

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
    await w?.prisma.auditLog.deleteMany({ where: { entityType: "STOCK_RULE_COUNTS" } });
    await w?.prisma.return.deleteMany({ where: { tenantId: w.tenantId } });
    await w?.cleanup();
  }, 120_000);
  beforeEach(() => {
    compare = new LineStockCompare(w.prisma);
    saves = [];
    stockSaves.note = (save) => {
      const at = new Date();
      const saved = afterCommit.getStore()!;
      saved.push(() => void saves.push({ save: { ...save, kept: goodsKept.get(saved) }, at }));
    };
  });
  const counts = (on = compare) => on.totals;

  /** What the log says about the saves so far; a save on which both agree leaves no line. */
  async function log(on = compare) {
    const lines: any[] = [];
    const keep = (text: string) =>
      void (text.includes("{") && lines.push(JSON.parse(text.slice(text.indexOf("{")))));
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
      w.prisma.tenantTransaction((tx: any) =>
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
  /** The product gets its first box size, 12, with the person's answer on the goods sold so far. */
  const answerPack = (productId: string, reading: "box" | "piece") =>
    w.inTenant(() =>
      w.prisma.tenantTransaction(async (tx: any) => {
        const data: Record<string, unknown> = { unitsPerBox: 12 };
        const pack = { from: null, to: 12, reading, data, actorId: null };
        await applyPackIntroduction(tx, { tenantId: w.tenantId, productId, ...pack });
        await tx.product.update({ where: { id: productId }, data });
      }),
    );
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
    expect(counts()).toEqual({ same: 4 });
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
      },
    ]);
    expect(counts()).toEqual({ differs: 1 });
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
    expect((await log()).map((l) => l.notCompared)).toEqual([{ [why]: 1 }]);
    expect(counts()).toEqual({ [why]: 1 });
  });

  it("4 of 10 delivered, then the customer is deleted: today's 6 back are right, and not compared", async () => {
    const { p, o, id } = await place(10);
    const { id: userId } = await w.prisma.user.create({
      data: { email: `${o}@example.invalid`, username: o, role: "CUSTOMER", tenantId: w.tenantId },
    });
    const own = { userId, businessName: "acme", contactName: "acme", tenantId: w.tenantId };
    const { id: customerId } = await w.prisma.customer.create({ data: own });
    await w.prisma.orderItem.update({ where: { id }, data: { deliveredQty: 4 } });
    const part = { customerId, status: "PARTIALLY_DELIVERED" as const };
    await w.prisma.order.update({ where: { id: o }, data: part });
    await w.inTenant(() =>
      w.prisma.tenantTransaction((tx: any) =>
        releaseLiveOrderStockInTx(tx, w.tenantId, (compare as any).logger, [customerId]),
      ),
    );
    expect(await log()).toMatchObject([{ event: "DELETE", notCompared: { partDelivery: 1 } }]);
    expect(await w.stockOf(p)).toBe(996);
  });

  it("two products not compared in one save: one line, both counted; a test business's line says so", async () => {
    const { p, o, id } = await place(10);
    const other = await w.product(`p${++made}`, 1000);
    await save(o, [
      { id, productId: p, qty: 10 },
      { productId: other, qty: 1 },
    ]);
    await log();
    const draft = () =>
      w.inTenant(() => w.orders.changeStatus(o, { status: "DRAFT", reason: "Test" }, w.jwt));
    await draft();
    const [line, ...more] = await log();
    expect([line.notCompared, line.test, more]).toEqual([{ noStep: 2 }, undefined, []]);
    expect(counts()).toMatchObject({ noStep: 2 });
    await w.inTenant(() => w.orders.changeStatus(o, { status: "PENDING" }, w.jwt));
    await log();
    const before = { ...counts() };
    jest.mocked(isTestTenantSlug).mockReturnValueOnce(true);
    await draft();
    expect(await log()).toMatchObject([{ test: true, notCompared: { noStep: 2 } }]);
    expect(counts()).toEqual(before);
  });

  it("an old line whose stock rows prove what it took is compared like any other", async () => {
    const { p, o, id } = await place(10);
    await deliver(o, id, 10);
    await w.prisma.orderItem.update({ where: { id }, data: { outPieces: null, packAtSale: null } });
    await settle(o, { [id]: 7 });
    expect(await log()).toMatchObject([{ today: 0, rule: -3, steps: [["cut", id, 3]] }]);
    expect(await w.stockOf(p)).toBe(990);
    // The look works the line's figures out and stores none of them.
    const line = await w.prisma.orderItem.findUniqueOrThrow({ where: { id } });
    expect([line.outPieces, line.packAtSale]).toEqual([null, null]);
  });

  it.each([
    ["Boxes", "box" as const, 36, []],
    // W-3366: two more singles take two boxes' worth today.
    ["Pieces", "piece" as const, 3, [{ today: 24, rule: 2 }]],
  ])(
    "sold as 10 singles, then answered %s for 12: both sides count in the answer's size",
    async (_, reading, back, twoMore) => {
      const { p, o, id } = await place(10);
      const open = await place(10, p);
      await deliver(o, id, 10);
      await answerPack(p, reading);
      await settle(o, { [id]: 7 });
      expect(await log()).toMatchObject([{ today: 0, rule: -back, steps: [["cut", id, back]] }]);
      // A save that moves goods after the answer is compared too: its own SALE row is in by then.
      await save(open.o, [{ id: open.id, productId: p, qty: 12 }]);
      const lines = await log();
      expect(lines).toHaveLength(twoMore.length);
      expect(lines).toMatchObject(twoMore);
    },
  );

  it("the save itself can't say in which size its goods left: named, not taken for a second save", async () => {
    const { p, o } = await place(10);
    await answerPack(p, "piece");
    const boxes = { productId: p, qty: 12, boxes: 1, pieces: 0, unitPrice: 5 };
    await save(o, [boxes], true);
    expect((await log()).map((l) => l.notCompared)).toEqual([{ sizeUnknown: 1 }]);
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

  it("a line changed again before the look: not compared", async () => {
    const { p, o, id } = await place(10);
    await save(o, [{ id, productId: p, qty: 12 }]);
    await w.prisma.orderItem.update({ where: { id }, data: { outPieces: 10 } });
    expect((await log()).map((l) => l.notCompared)).toEqual([{ changed: 1 }]);
  });

  it("an error in the comparison is logged and counted, and the save has long gone through", async () => {
    const { p, o, id } = await place(10);
    await save(o, [{ id, productId: p, qty: 12 }]);
    const broken = new LineStockCompare({
      tenant: { findFirst: async () => null },
      order: { findFirst: () => Promise.reject(new Error("no connection")) },
      auditLog: { upsert: () => Promise.reject(new Error("no connection")) },
    } as never);
    expect(await log(broken)).toMatchObject([{ failed: "no connection" }]);
    expect(counts(broken)).toEqual({ failed: 1 });
    expect(await w.stockOf(p)).toBe(988);
  });

  /** 10 bare boxes sold at 24 a box; the product's box is 12 since, and nobody answered for it. */
  const soldAt24 = async () => {
    const p = await w.product(`p${++made}`, 1000);
    await w.prisma.product.update({ where: { id: p }, data: { unitsPerBox: 24 } });
    const sale = await place(10, p);
    await w.prisma.product.update({ where: { id: p }, data: { unitsPerBox: 12 } });
    await log();
    return sale;
  };
  it.each<[string, number, number, (s: { p: string; o: string; id: string }) => Promise<unknown>]>([
    ["cut to 7", -36, -72, ({ p, o, id }) => save(o, [{ id, productId: p, qty: 7 }])],
    ["raised to 13", 36, 72, ({ p, o, id }) => save(o, [{ id, productId: p, qty: 13 }])],
    [
      "line taken off",
      -120,
      -240,
      async ({ o }) => {
        const other = await w.product(`p${++made}`, 1000);
        await save(o, [{ productId: other, qty: 1, unitPrice: 5 }], true);
      },
    ],
    ["order deleted", -120, -240, ({ o }) => w.inTenant(() => w.orders.deleteOrder(o, w.jwt))],
    [
      "order cancelled",
      -120,
      -240,
      ({ o }) =>
        w.inTenant(() => w.orders.changeStatus(o, { status: "CANCELLED", reason: "Test" }, w.jwt)),
    ],
  ])("sold at 24, the box is 12 now, %s: today %i, the rule %i", async (_, today, rule, act) => {
    const sale = await soldAt24();
    await act(sale);
    const lines = (await log()).filter((l) => l.productId === sale.p);
    expect(lines).toMatchObject([{ today, rule }]);
  });

  it("today's rule a box off at random, on paper: the log names every one, with both figures", async () => {
    const { p, o, id } = await place(400);
    let seed = 3505;
    const roll = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    let qty = 400;
    for (let i = 0; i < 20; i++) {
      const next = 1 + Math.floor(roll() * 800);
      if (next === qty) continue;
      await save(o, [{ id, productId: p, qty: next }]);
      const off = roll() < 0.5 ? 12 : -12;
      const moved = saves[0].save.moved as Map<string, number>;
      moved.set(p, moved.get(p)! + off);
      await w.prisma.orderItem.update({ where: { id }, data: { outPieces: { increment: off } } });
      await row(p, "SALE", -off, orderStockReference(o));
      expect(await log()).toMatchObject([{ today: next - qty + off, rule: next - qty }]);
      // The paper fault is taken back, so the next save starts from what is true.
      await w.prisma.orderItem.update({ where: { id }, data: { outPieces: next } });
      await row(p, "SALE", off, orderStockReference(o));
      qty = next;
    }
  });

  it.each<[string, number]>([
    ["raised", 15],
    ["cut", 7],
  ])(
    "%s by an older server that writes no figures, then cancelled: named, no difference",
    async (_, qty) => {
      const { p, o, id } = await place(10);
      await log();
      await w.prisma.orderItem.update({ where: { id }, data: { qty } });
      await row(p, "SALE", 10 - qty, orderStockReference(o));
      await w.inTenant(() =>
        w.orders.changeStatus(o, { status: "CANCELLED", reason: "Test" }, w.jwt),
      );
      expect((await log()).map((l) => l.notCompared)).toEqual([{ figuresBehind: 1 }]);
    },
  );

  it("a save undone after the stock moved, or refused for credit: never looked at", async () => {
    const { p, o, id } = await place(10);
    await deliver(o, id, 10);
    await log();
    const fail = new Error("undone");
    const settleItself = w.orders.settleStockForEdit;
    // The credit check refuses here, after the settle and inside the same transaction.
    w.orders.settleStockForEdit = async (...a: unknown[]) => {
      await settleItself.apply(w.orders, a);
      throw fail;
    };
    try {
      await expect(settle(o, { [id]: 7 })).rejects.toBe(fail);
      await expect(save(o, [{ id, productId: p, qty: 12 }])).rejects.toBe(fail);
    } finally {
      delete w.orders.settleStockForEdit;
    }
    expect(saves).toEqual([]);
    expect(await w.stockOf(p)).toBe(990);
  });

  it("a save still open is not looked at; once it is in, a look that breaks can't fail it", async () => {
    let inSave = 0;
    stockSaves.note = (one) =>
      afterCommit.getStore()!.push(() => {
        saves.push({ save: one, at: new Date() });
        throw new Error("the look broke");
      });
    const { p, o, id } = await place(10);
    const held = await w.prisma.orderItem.findMany({ where: { orderId: o } });
    saves = [];
    const done = await w.inTenant(() =>
      w.prisma.tenantTransaction(async (tx: any) => {
        const final = [await tx.orderItem.update({ where: { id }, data: { qty: 12 } })];
        await w.orders.settleStockForEdit(tx, { id: o, status: "PENDING" }, held, final, w.jwt);
        inSave = saves.length;
        return "saved";
      }),
    );
    await new Promise((r) => setTimeout(r, 0));
    expect([done, inSave, saves.length]).toEqual(["saved", 0, 1]);
    expect(await w.stockOf(p)).toBe(988);
  });

  it("the day's counts are in the database, over two servers, without test businesses; none says 0", async () => {
    const mailLine = async () => {
      jest.spyOn(Date, "now").mockReturnValue(new Date().getTime() + 86_400_000);
      const line = await stockRuleDay(w.prisma);
      jest.restoreAllMocks();
      return line;
    };
    await w.prisma.auditLog.deleteMany({ where: { entityType: "STOCK_RULE_COUNTS" } });
    const none = "0 stock changes compared, 0 different. Not compared: 0.";
    expect(await mailLine()).toContain(none);
    const { p, o, id } = await place(10);
    jest.mocked(isTestTenantSlug).mockReturnValueOnce(true);
    await save(o, [{ id, productId: p, qty: 11 }]);
    await log();
    expect(await mailLine()).toContain(none);
    await save(o, [{ id, productId: p, qty: 12 }]);
    await log();
    await deliver(o, id, 12);
    await settle(o, { [id]: 7 });
    await log(new LineStockCompare(w.prisma));
    await deliver(o, id, 4);
    await settle(o, { [id]: 3 });
    await log();
    expect(await mailLine()).toContain(
      "2 stock changes compared, 1 different. Not compared: partDelivery 1.",
    );
    // Counts and reasons only, and in no business's own history: that reads its own rows, and these have no business.
    const rows = await w.prisma.auditLog.findMany({ where: { entityType: "STOCK_RULE_COUNTS" } });
    expect(rows.map((x) => [x.tenantId, x.meta])).toEqual(
      expect.arrayContaining([
        [null, { same: 1, partDelivery: 1 }],
        [null, { differs: 1 }],
      ]),
    );
    const own = await w.inTenant<unknown[]>(() =>
      w.prisma.forTenant().auditLog.findMany({ where: { entityType: "STOCK_RULE_COUNTS" } }),
    );
    expect(own).toEqual([]);
  });

  it("a person answered that the customer keeps the goods: its own reason, for that line's product only", async () => {
    const a = await place(10);
    await deliver(a.o, a.id, 10);
    const settleItself = w.orders.settleStockForEdit;
    const cut = async (kept: string) => {
      w.orders.settleStockForEdit = async (...args: unknown[]) => {
        markGoodsKept([kept]);
        await settleItself.apply(w.orders, args);
      };
      await settle(a.o, { [a.id]: 7 }).finally(() => delete w.orders.settleStockForEdit);
      return log();
    };
    expect(await cut(a.id)).toMatchObject([{ notCompared: { goodsKept: 1 } }]);
    await deliver(a.o, a.id, 10);
    await w.prisma.orderItem.update({ where: { id: a.id }, data: { qty: 10 } });
    expect(await cut("another line")).toMatchObject([{ today: 0, rule: -3 }]);
  });

  describe("what waits for the commit (tenantTransaction)", () => {
    const ran: string[] = [];
    const queue = (name: string) => afterCommit.getStore()!.push(() => void ran.push(name));
    const settled = () => new Promise((r) => setTimeout(r, 0));
    beforeEach(() => ran.splice(0));

    it("nothing queued: the same answer, the same error", async () => {
      expect(await w.prisma.tenantTransaction(async () => 7)).toBe(7);
      const error = new Error("own");
      await expect(w.prisma.tenantTransaction(() => Promise.reject(error))).rejects.toBe(error);
    });
    it("a note that throws, rejects or hangs changes and delays nothing", async () => {
      const answer = await w.prisma.tenantTransaction(async () => {
        const all = afterCommit.getStore() as Array<() => unknown>;
        all.push(() => {
          throw new Error("throws");
        });
        all.push(() => Promise.reject(new Error("rejects")));
        all.push(() => new Promise(() => undefined));
        queue("last");
        return "saved";
      });
      await settled();
      expect([answer, ran]).toEqual(["saved", ["last"]]);
    });
    it("rolled back runs none; its retry runs once", async () => {
      const once = (fail: boolean) =>
        w.prisma.tenantTransaction(async () => {
          queue("save");
          if (fail) throw new Error("try again");
        });
      await expect(once(true)).rejects.toThrow("try again");
      await settled();
      expect(ran).toEqual([]);
      await once(false);
      await settled();
      expect(ran).toEqual(["save"]);
    });
    it("a second attempt of one transaction keeps nothing of the first", async () => {
      const real = w.prisma.$transaction.bind(w.prisma) as any;
      jest.spyOn(w.prisma, "$transaction").mockImplementationOnce(async (fn: any, o: any) => {
        const lost = async (tx: unknown) => Promise.reject(new Error(await fn(tx)));
        await expect(real(lost, o)).rejects.toThrow("saved");
        return real(fn, o);
      });
      const answer = await w.prisma.tenantTransaction(async () => {
        queue("save");
        return "saved";
      });
      await settled();
      expect([answer, ran]).toEqual(["saved", ["save"]]);
    });
    it("nested: all wait for the outer commit, and run once; an undone one takes its own along", async () => {
      const inner = (name: string, fail = false) =>
        w.prisma.tenantTransaction(async () => {
          queue(name);
          if (fail) throw new Error("inner undone");
        });
      const outer = (fail: boolean) =>
        w.prisma.tenantTransaction(async () => {
          await inner("inner");
          await expect(inner("undone", true)).rejects.toThrow("inner undone");
          queue("outer");
          await settled();
          expect(ran).toEqual([]);
          if (fail) throw new Error("outer undone");
        });
      await expect(outer(true)).rejects.toThrow("outer undone");
      await settled();
      expect(ran).toEqual([]);
      await outer(false);
      await settled();
      expect(ran).toEqual(["inner", "outer"]);
    });
    it("nested in one that has ended: nobody is left to wait for, so it runs after its own commit", async () => {
      let late!: Promise<unknown>;
      await w.prisma.tenantTransaction(async () => {
        late = settled().then(async () => {
          while (ran[0] !== "outer") await settled();
          await w.prisma.tenantTransaction(async () => queue("late"));
        });
        queue("outer");
      });
      await late;
      await settled();
      expect(ran).toEqual(["outer", "late"]);
    });
  });

  it("the same saves with and without the log: the same lines, stock rows and shelf", async () => {
    const story = async () => {
      const { p, o, id } = await place(10);
      await save(o, [{ id, productId: p, qty: 12.5 }]);
      await save(o, [{ productId: p, qty: 9, unitPrice: 5 }], true);
      const [line] = await w.prisma.orderItem.findMany({ where: { orderId: o } });
      await deliver(o, line.id, 9);
      await settle(o, { [line.id]: 7 });
      await (compare as any).last;
      const of = { where: { productId: p }, orderBy: { createdAt: "asc" as const } };
      const lines = await w.prisma.orderItem.findMany(of);
      const rows = await w.prisma.stockMovement.findMany(of);
      return JSON.stringify([
        lines.map((l) => [l.qty, l.deliveredQty, l.outPieces, l.packAtSale, l.status, l.subtotal]),
        rows.map((r) => [r.type, r.quantity, r.stockAfter, r.notes]),
        await w.stockOf(p),
      ]);
    };
    stockSaves.note = undefined;
    const without = await story();
    compare.onModuleInit();
    const spy = jest.spyOn((compare as any).logger, "log").mockImplementation(() => undefined);
    const beside = await story();
    expect(beside).toEqual(without);
    expect(counts()).toEqual({ same: 2, differs: 1 });
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("outside a transaction it is named; a full queue drops the look, not the save; a stop counts what waits", async () => {
    const kept: any[] = [];
    const db = { auditLog: { upsert: async (q: any) => void kept.push(q.update.meta) } };
    const on = new LineStockCompare(db as never);
    jest.spyOn((on as any).logger, "log").mockImplementation(() => undefined);
    jest.spyOn(on, "compare").mockReturnValue(new Promise(() => undefined));
    (on as any).testing = true; // the one it hangs on is a test business: the others count all the same
    on.onModuleInit();
    const one = { tenantId: "t", order: { id: "o", status: "PENDING" }, held: [], final: [] };
    stockSaves.note!(one as never);
    const queue: Array<() => void> = [];
    afterCommit.run(queue, () => {
      for (let i = 0; i < 201; i++) stockSaves.note!(one as never);
    });
    expect(on.compare).not.toHaveBeenCalled();
    queue.forEach((run) => run());
    await on.onModuleDestroy();
    expect(kept).toEqual([{ noTransaction: 1, busy: 1, restart: 200 }]);
    expect(stockSaves.note).toBeUndefined();
  });
});
