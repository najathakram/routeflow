/**
 * W-3345: every order line knows its own stock. `outPieces` is what really left the shelf for it and `packAtSale` the pack it
 * left in, both written in the transaction of the SALE rows. Nothing reads them yet, so no shelf figure here is new.
 * Real OrdersService, real Postgres, one throwaway `qa-*` tenant. The page doors, the bill, the drivers and random presses are
 * in inventory/stock-today.db.spec.ts; standing orders and the door in their own specs.
 */
import { Logger } from "@nestjs/common";
import { describeDb } from "../common/testing/db-spec";
import { buildOrderStockWorld, type OrderStockWorld } from "../inventory/testing/order-stock-world";
import { expectLedgerConsistent } from "../inventory/testing/ledger-consistency";
import { applyPackIntroduction } from "../products/pack-intro-apply";
import { nightlyFindings } from "../invoices/nightly-checks";
import { mergeLineFigures } from "./line-stock-proof";
import { askEditTotal } from "./order-edit-total";
import { settleStockForEdit } from "./order-stock";

describeDb("W-3345: a line's own stock", () => {
  let w: OrderStockWorld;
  beforeAll(async () => {
    w = await buildOrderStockWorld("w3345", "line-stock-record.db.spec.ts");
    Object.assign(w.orders, { oversellReader: { read: async () => "off" } });
  }, 120_000);
  afterAll(async () => {
    await w?.cleanup();
  }, 120_000);

  let made = 0;
  const product = async (pack: number | null = null) => {
    const id = await w.product(`p${++made}`, 1000);
    if (pack) await repack(id, pack);
    return id;
  };
  const repack = (id: string, unitsPerBox: number) =>
    w.prisma.product.update({ where: { id }, data: { unitsPerBox } });
  const place = async (items: object[], extra: object = {}, skipAutoMerge = true) =>
    (
      await w.inTenant<{ id: string }>(() =>
        w.orders.create({ customerId: w.customerId, items, ...extra }, w.jwt, { skipAutoMerge }),
      )
    ).id;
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

  it("one line gives what the other takes, while a sale or a count holds the product: the save doesn't wait", async () => {
    const p = await product();
    const o = await place([{ productId: p, qty: 10 }]);
    await save(o, [{ productId: p, qty: 5 }]);
    const [a, b] = await w.prisma.orderItem.findMany({
      where: { orderId: o },
      orderBy: { qty: "desc" },
    });
    let ended = false;
    const other = w.prisma.$transaction(async (tx: any) => {
      await tx.$executeRaw`SELECT id FROM "Product" WHERE id = ${p} FOR NO KEY UPDATE`;
      await new Promise((done) => setTimeout(done, 3000));
      ended = true;
    });
    await new Promise((done) => setTimeout(done, 300));
    await save(o, [
      { id: a.id, productId: p, qty: 7 },
      { id: b.id, productId: p, qty: 8 },
    ]);
    expect(ended).toBe(false);
    await other;
    expect((await own(o)).map(([n]) => n)).toEqual([7, 8]);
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

    it("another product picked on the line instead: it starts anew, whatever came back of the 120", async () => {
      const { o } = await tenPacks();
      const q = await product(6);
      const id = (await w.prisma.orderItem.findFirstOrThrow({ where: { orderId: o } })).id;
      await save(o, [{ id, substituteProductId: q, boxes: 3, pieces: 0, qty: 18 }]);
      expect(await own(o)).toEqual([[18, 6]]);
      await addsUp(q);
    });

    it("two lines of a product, each has its own; taken off and sent as another product, the new one starts its own", async () => {
      const [p, q] = [await product(), await product()];
      const o = await place([{ productId: p, qty: 10 }]);
      await save(o, [{ productId: p, qty: 4 }]);
      const lines = await w.prisma.orderItem.findMany({
        where: { orderId: o },
        orderBy: { qty: "desc" },
      });
      await save(
        o,
        lines.map(({ id }, i) => ({ id, productId: p, qty: [6, 9][i], unitPrice: 5 })),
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
      await save(o, [{ productId: p, qty: 14 }], true, { ...w.jwt, role: "CUSTOMER" });
      expect(await own(o)).toEqual([[14, 1]]);
      await addsUp(p);
    });
  });

  /** The product's first box size, 12, with the answer the page asks for; `hold`: the save takes that long to end. */
  const answer = (productId: string, reading: "piece" | "box", hold = 0, to = 12) =>
    w.inTenant(() =>
      w.prisma.tenantTransaction(async (tx: any) => {
        const data: Record<string, unknown> = { unitsPerBox: to };
        await applyPackIntroduction(tx, {
          tenantId: w.tenantId,
          productId,
          from: null,
          to,
          reading,
          data,
          actorId: null,
        });
        await tx.product.update({ where: { id: productId }, data });
        if (hold) await new Promise((done) => setTimeout(done, hold));
      }),
    );
  /** "Boxes" is being saved, and before that ends somebody else saves. */
  const during = async (productId: string, other: () => Promise<unknown>) => {
    const boxes = answer(productId, "box", 1500);
    await new Promise((done) => setTimeout(done, 700));
    await Promise.all([boxes, other()]);
  };
  const buyer = () => ({ ...w.jwt, role: "CUSTOMER" });
  /** As `addsUp`, with every row in today's pieces: one from before a "Boxes" answer counts 12 times. */
  const addsUpNow = async (productId: string) => {
    const lines = await w.prisma.orderItem.findMany({ where: { productId } });
    const rows = await w.prisma.stockMovement.findMany({ where: { productId, type: "SALE" } });
    const boxes = (
      await w.prisma.auditLog.findMany({
        where: { entityId: productId, action: "product.pack_introduced" },
      })
    ).filter((a) => (a.meta as any).reading === "box");
    const now = (r: (typeof rows)[number]) =>
      Number(r.quantity) * 12 ** boxes.filter((b) => b.createdAt > r.createdAt).length;
    expect(lines.reduce((s, l) => s + Number(l.outPieces), 0)).toBeCloseTo(
      0 - rows.reduce((s, r) => s + now(r), 0),
      3,
    );
  };
  /** As the server before the release leaves a line. */
  const forget = (orderId: string) =>
    w.prisma.orderItem.updateMany({
      where: { orderId },
      data: { outPieces: null, packAtSale: null },
    });
  const lineOf = async (orderId: string) =>
    (await w.prisma.orderItem.findFirstOrThrow({ where: { orderId } })).id;

  // 10 singles sold, then 12 a box: the size stays 1 (12 once "Boxes" is answered), whatever the shelf does today.
  describe.each(["after", "before"])(
    "10 singles sold %s the release, then a first box size",
    (when) => {
      const sold = async (reading: "piece" | "box") => {
        const p = await product();
        const o = await place([{ productId: p, qty: 10 }]);
        if (when === "before") await forget(o);
        await answer(p, reading);
        return { p, o, shelf: await w.stockOf(p) };
      };

      it("Pieces: back to draft, 10 to 8, placed again", async () => {
        const { p, o } = await sold("piece");
        await status(o, "DRAFT");
        expect((await own(o))[0][1]).toBe(1);
        await save(o, [{ id: await lineOf(o), productId: p, qty: 8 }]);
        await status(o, "PENDING");
        expect((await own(o))[0][1]).toBe(1);
        await addsUp(p);
      });

      it("Pieces: a draft's list saved again keeps the size; another product on a line starts its own", async () => {
        const { p, o } = await sold("piece");
        const q = await product(6);
        await status(o, "DRAFT");
        await save(o, [{ productId: p, qty: 10, unitPrice: 5 }], true);
        expect((await own(o))[0][1]).toBe(1);
        await addsUp(p);
        const id = await lineOf(o);
        await save(o, [{ id, substituteProductId: q, boxes: 3, pieces: 0, qty: 18 }]);
        expect((await own(o))[0][1]).toBeNull();
        await status(o, "PENDING");
        expect((await own(o))[0][1]).toBe(6);
        await addsUp(q);
      });

      it("Pieces: another product picked on the line starts its own", async () => {
        const { o } = await sold("piece");
        const q = await product(6);
        const line = { id: await lineOf(o), substituteProductId: q };
        await save(o, [{ ...line, boxes: 3, pieces: 0, qty: 18 }]);
        expect(await own(o)).toEqual([[18, 6]]);
        await addsUp(q);
      });

      it("Pieces: cancelled and reopened", async () => {
        const { p, o } = await sold("piece");
        await status(o, "CANCELLED");
        await w.inTenant(() => w.orders.reopenOrder(o));
        expect((await own(o))[0][1]).toBe(1);
        await addsUp(p);
      });

      it("Boxes: the 10 are 120 now; cut to 7, 84 stay out; back to draft and placed again", async () => {
        const { p, o, shelf } = await sold("box");
        await save(o, [{ id: await lineOf(o), productId: p, qty: 7 }]);
        expect(await own(o)).toEqual([[84, 12]]);
        expect(await w.stockOf(p)).toBe(shelf + 36);
        await status(o, "DRAFT");
        expect(await own(o)).toEqual([[0, 12]]);
        await status(o, "PENDING");
        expect(await own(o)).toEqual([[84, 12]]);
      });

      it("Boxes answered while it is a draft: placed again it is 120 in the size of 12", async () => {
        const p = await product();
        const o = await place([{ productId: p, qty: 10 }]);
        if (when === "before") await forget(o);
        await status(o, "DRAFT");
        await answer(p, "box");
        await status(o, "PENDING");
        expect(await own(o)).toEqual([[120, 12]]);
      });

      it("only the price changed: nothing moves, and the next change still starts from 10", async () => {
        const { p, o, shelf } = await sold("box");
        const line = { id: await lineOf(o), productId: p };
        await save(o, [{ ...line, qty: 10, unitPrice: 4 }]);
        expect(await own(o)).toEqual([when === "before" ? [null, null] : [10, 1]]);
        expect(await w.stockOf(p)).toBe(shelf);
        await save(o, [{ ...line, qty: 7 }]);
        expect(await own(o)).toEqual([[84, 12]]);
        await addsUpNow(p);
      });

      it("Pieces: the customer sends 5, then 30: size 1, and the pieces add up below 0 too", async () => {
        const { p, o } = await sold("piece");
        const send = async (qty: number) => {
          await save(o, [{ productId: p, qty }], true, buyer());
          const [figures] = await own(o);
          await addsUp(p);
          return figures;
        };
        expect(await send(5)).toEqual([-50, 1]);
        expect(await send(30)).toEqual([250, 1]);
      });

      it("Pieces: back to draft, the list saved with 8, placed: the pieces add up", async () => {
        const { p, o } = await sold("piece");
        await status(o, "DRAFT");
        await save(o, [{ productId: p, qty: 8, unitPrice: 5 }], true);
        await addsUp(p);
        await status(o, "PENDING");
        expect((await own(o))[0][1]).toBe(1);
        await addsUp(p);
      });

      it("Pieces: a bill filled in the 12, the customer sends the same list without it: never size 12", async () => {
        const { p, o } = await sold("piece");
        const id = await lineOf(o);
        await w.prisma.orderItem.update({ where: { id }, data: { unitsPerBox: 12 } });
        await save(o, [{ productId: p, qty: 10 }], true, buyer());
        expect(await own(o)).toEqual([[null, null]]);
      });
    },
  );

  describe("lines sold before the release", () => {
    const old = async (qty: number) => {
      const p = await product();
      const o = await place([{ productId: p, qty }]);
      await forget(o);
      return { p, o, id: await lineOf(o) };
    };

    it("know their own from the first save on, when the sale's rows say the same as its lines", async () => {
      const { p, o, id } = await old(2.375);
      await save(o, [{ id, productId: p, qty: 12 }]);
      expect(await own(o)).toEqual([[12, 1]]);
      await addsUp(p);
    });

    it("one goes from 10 to 5, and a line of another product takes the 5 over", async () => {
      const { p, o, id } = await old(10);
      const q = await product();
      await save(o, [{ productId: q, qty: 5 }]);
      const other = await w.prisma.orderItem.findFirstOrThrow({
        where: { orderId: o, productId: q },
      });
      await save(o, [
        { id, productId: p, qty: 5 },
        { id: other.id, substituteProductId: p, qty: 5 },
      ]);
      expect(await own(o)).toEqual([
        [5, 1],
        [5, 1],
      ]);
      await addsUp(p);
    });

    it("sent again as a list, and beside a new line", async () => {
      const { p, o } = await old(10);
      await save(o, [{ productId: p, qty: 9, unitPrice: 5 }], true);
      expect(await own(o)).toEqual([[9, 1]]);
      await save(o, [{ productId: p, qty: 4 }]);
      expect(await own(o)).toEqual([
        [9, 1],
        [4, 1],
      ]);
      await addsUp(p);
    });

    it("cancelled before the release, reopened after a first box size: the cancel's row says 10 singles", async () => {
      const p = await product();
      const o = await place([{ productId: p, qty: 10 }]);
      await status(o, "CANCELLED");
      await forget(o);
      await answer(p, "piece");
      await w.inTenant(() => w.orders.reopenOrder(o));
      expect((await own(o))[0][1]).toBe(1);
      await addsUp(p);
    });

    it("a split with no pack of its own: its rows prove the pieces, and the size stays empty; after an answer both do", async () => {
      const { p, o, id } = await old(10);
      await w.prisma.orderItem.update({ where: { id }, data: { boxes: 10, pieces: 0 } });
      await save(o, [{ id, productId: p, qty: 9 }]);
      expect((await own(o))[0][1]).toBeNull();
      await addsUp(p);
      await forget(o);
      await answer(p, "piece");
      await save(o, [{ id, productId: p, qty: 8 }]);
      expect(await own(o)).toEqual([[null, null]]);
    });

    describe("whose rows say something else", () => {
      const unproved = async () => {
        const made = await old(10);
        await w.prisma.stockMovement.updateMany({
          where: { productId: made.p, type: "SALE" },
          data: { quantity: -8 },
        });
        return made;
      };

      it("stay empty when changed, sent again as a list, or cancelled; the shelf moves as before", async () => {
        const { p, o, id } = await unproved();
        await save(o, [{ id, productId: p, qty: 12 }]);
        expect(await own(o)).toEqual([[null, null]]);
        await save(o, [{ productId: p, qty: 9, unitPrice: 5 }], true);
        expect(await own(o)).toEqual([[null, null]]);
        expect(await w.stockOf(p)).toBe(991);
        await status(o, "CANCELLED");
        expect(await own(o)).toEqual([[null, null]]);
        expect(await w.stockOf(p)).toBe(1000);
      });

      it("stay empty when cancelled and reopened, also with a first box size in between", async () => {
        const { p, o } = await unproved();
        await status(o, "CANCELLED");
        await w.inTenant(() => w.orders.reopenOrder(o));
        expect(await own(o)).toEqual([[null, null]]);
        expect(await w.stockOf(p)).toBe(990);
        await answer(p, "piece");
        await status(o, "CANCELLED");
        await forget(o);
        await w.prisma.stockMovement.updateMany({
          where: { productId: p, type: "SALE" },
          data: { quantity: -8 },
        });
        await w.inTenant(() => w.orders.reopenOrder(o));
        expect(await own(o)).toEqual([[null, null]]);
      });

      it("a new line beside one knows its own", async () => {
        const { p, o } = await unproved();
        await save(o, [{ productId: p, qty: 4 }]);
        expect(await own(o)).toEqual(
          expect.arrayContaining([
            [null, null],
            [4, 1],
          ]),
        );
      });
    });
  });

  describe('"Boxes" is saved at the same time', () => {
    const line = (o: string) => w.prisma.orderItem.findFirstOrThrow({ where: { orderId: o } });

    it("as 10 singles go to 7: 84 out, and a later price change leaves them", async () => {
      const p = await product();
      const o = await place([{ productId: p, qty: 10 }]);
      const { id } = await line(o);
      await during(p, () => save(o, [{ id, productId: p, qty: 7 }]));
      expect(await own(o)).toEqual([[84, 12]]);
      await save(o, [{ id, productId: p, qty: 7, unitPrice: 4 }]);
      expect(await own(o)).toEqual([[84, 12]]);
      await addsUpNow(p);
    });

    it.each(["edit", "draft"])("as a list is saved again (%s)", async (kind) => {
      const p = await product();
      const o = await place([{ productId: p, qty: 10 }]);
      if (kind === "draft") await status(o, "DRAFT");
      await during(p, () => save(o, [{ productId: p, qty: 7, unitPrice: 5 }], true));
      if (kind === "draft") await status(o, "PENDING");
      expect(await own(o)).toEqual([[84, 12]]);
      await addsUpNow(p);
    });

    it("as one line gives what another takes", async () => {
      const p = await product();
      const o = await place([{ productId: p, qty: 10 }]);
      await save(o, [{ productId: p, qty: 5 }]);
      const [a, b] = await w.prisma.orderItem.findMany({
        where: { orderId: o },
        orderBy: { qty: "desc" },
      });
      await during(p, () =>
        save(o, [
          { id: a.id, productId: p, qty: 7 },
          { id: b.id, productId: p, qty: 8 },
        ]),
      );
      await addsUpNow(p);
      await save(o, [{ id: a.id, productId: p, qty: 6 }]);
      await addsUpNow(p);
    });

    it("as the order is cancelled", async () => {
      const p = await product();
      const o = await place([{ productId: p, qty: 10 }]);
      await during(p, () => status(o, "CANCELLED"));
      expect(await own(o)).toEqual([[0, 12]]);
    });
  });

  it.each(["list", "line"])(
    'a draft with the size of 1, its %s saved again, "Boxes", placed: 120 out, 0 once cancelled',
    async (how) => {
      const [p, q] = [await product(), await product()];
      const o = await place([{ productId: p, qty: 10 }]);
      await status(o, "DRAFT");
      const items = [
        { productId: p, qty: 10, unitPrice: 5 },
        { productId: q, qty: 4, unitPrice: 5 },
      ];
      if (how === "list") await save(o, items, true);
      else await save(o, [{ id: await lineOf(o), ...items[0] }, items[1]]);
      await answer(p, "box");
      await status(o, "PENDING");
      const of = async () => {
        const l = await w.prisma.orderItem.findFirstOrThrow({
          where: { orderId: o, productId: p },
        });
        return [Number(l.outPieces), l.packAtSale];
      };
      expect(await of()).toEqual([120, 12]);
      const other = await w.prisma.orderItem.findFirstOrThrow({
        where: { orderId: o, productId: q },
      });
      await save(o, [{ id: other.id, productId: q, qty: 5, unitPrice: 4 }]);
      expect(await of()).toEqual([120, 12]);
      await status(o, "CANCELLED");
      expect(await of()).toEqual([0, 12]);
      await addsUpNow(p);
    },
  );

  it.each([true, false])(
    "asking what an edit of a draft would cost writes nothing (list: %s)",
    async (list) => {
      const [p, q] = [await product(), await product()];
      const o = await place([{ productId: p, qty: 10 }]);
      await status(o, "DRAFT");
      const stored = () => w.prisma.orderItem.findMany({ where: { orderId: o } });
      const before = await stored();
      const line = list ? { productId: p } : { id: before[0].id, substituteProductId: q };
      const dto = { items: [{ ...line, qty: 7, unitPrice: 5 }], replaceAll: list };
      const total = await w.inTenant(() => askEditTotal(w.orders, o, dto as never, w.jwt as never));
      expect(total.subtotal).toBe(35);
      expect(await stored()).toEqual(before);
    },
  );

  it("a struck-off line that stays on a customer's draft keeps its own, the new line takes the rest", async () => {
    const p = await product();
    const o = await place([{ productId: p, qty: 10 }]);
    await save(o, [{ productId: p, qty: 5 }]);
    await repack(p, 12);
    const ten = await w.prisma.orderItem.findFirstOrThrow({ where: { orderId: o, qty: 10 } });
    await save(o, [{ id: ten.id, productId: p, qty: 0, action: "CANCEL" }]);
    await status(o, "DRAFT");
    await save(o, [{ productId: p, qty: 5 }], true, buyer());
    expect(await w.prisma.orderItem.count({ where: { orderId: o } })).toBe(2);
    await addsUp(p);
  });

  it('a draft, "Boxes", the pack cleared again, placed: both stay empty, and a second "Boxes" changes nothing', async () => {
    const p = await product();
    const o = await place([{ productId: p, qty: 10 }], { status: "DRAFT" });
    await answer(p, "box");
    await w.prisma.product.update({ where: { id: p }, data: { unitsPerBox: null } });
    await status(o, "PENDING");
    expect(await own(o)).toEqual([[null, null]]);
    await answer(p, "box");
    await save(o, [{ id: await lineOf(o), productId: p, qty: 9 }]);
    expect(await own(o)).toEqual([[null, null]]);
  });

  it('a line gets a product whose pack was cleared after "Boxes": both stay empty, also after the next cut', async () => {
    const [p, q] = [await product(), await product()];
    const o = await place([{ productId: p, qty: 5 }]);
    await answer(q, "box");
    await w.prisma.product.update({ where: { id: q }, data: { unitsPerBox: null } });
    const id = await lineOf(o);
    await save(o, [{ id, substituteProductId: q, qty: 10 }]);
    const first = await own(o);
    await save(o, [{ id, productId: q, qty: 9 }]);
    expect([...first, ...(await own(o))]).toEqual([
      [null, null],
      [null, null],
    ]);
    await expectLedgerConsistent(w.tenantId, [q]);
  });

  describe("a pack answer newer than the line: figures that add up to its rows, or none", () => {
    const cleared = async (p: string, reading: "piece" | "box") => {
      await answer(p, reading);
      await w.prisma.product.update({ where: { id: p }, data: { unitsPerBox: null } });
    };
    const knownAddsUp = async (o: string, p: string) => {
      if ((await own(o)).some(([out]) => out != null)) await addsUpNow(p);
    };

    it.each(["swapped", "placed late"])(
      '%s after "Pieces", then "Boxes", each cleared: empty through two cuts and the cancel',
      async (how) => {
        const [p, q] = [await product(), await product()];
        await cleared(q, "piece");
        const o = await place(
          [{ productId: how === "swapped" ? p : q, qty: how === "swapped" ? 5 : 10 }],
          how === "swapped" ? {} : { status: "DRAFT" },
        );
        const id = await lineOf(o);
        await cleared(q, "box");
        if (how === "swapped") await save(o, [{ id, substituteProductId: q, qty: 10 }]);
        else await status(o, "PENDING");
        const seen = await own(o);
        for (const qty of [9, 8]) {
          await save(o, [{ id, productId: q, qty }]);
          seen.push(...(await own(o)));
        }
        await status(o, "CANCELLED");
        expect([...seen, ...(await own(o))]).toEqual(Array(4).fill([null, null]));
        await expectLedgerConsistent(w.tenantId, [q]);
      },
    );

    it.each([
      ["12 and 24", [12, 24], [10]],
      ["12", [12], [10]],
      ["12, two new lines", [12], [10, 4]],
    ])(
      "own packs of %s that the customer's list drops: empty, then what the rows say or nothing",
      async (_name, packs, list) => {
        const p = await product(12);
        const o = await place([{ productId: p, boxes: 2, pieces: 0, qty: 24 }]);
        if (packs[1]) {
          await repack(p, 24);
          await save(o, [{ productId: p, boxes: 3, pieces: 0, qty: 72 }]);
        }
        await w.prisma.product.update({ where: { id: p }, data: { unitsPerBox: null } });
        await save(
          o,
          list.map((qty) => ({ productId: p, qty })),
          true,
          buyer(),
        );
        const n = (await own(o)).length;
        expect(await own(o)).toEqual(Array(n).fill([null, null]));
        await cleared(p, "box");
        const lines = await w.prisma.orderItem.findMany({ where: { orderId: o } });
        for (const cut of [1, 2]) {
          await save(
            o,
            lines.map((l) => ({ id: l.id, productId: p, qty: Number(l.qty) - cut })),
          );
          await knownAddsUp(o, p);
        }
        await status(o, "CANCELLED");
        await knownAddsUp(o, p);
      },
    );

    it('sold at 12, cleared, "Boxes": the rows count twelve times as much, so the figures are dropped', async () => {
      const p = await product(12);
      const o = await place([{ productId: p, boxes: 10, pieces: 0, qty: 120 }]);
      await asPacks(o, 10);
      const id = await lineOf(o);
      await cleared(p, "box");
      for (const qty of [11, 9]) {
        await save(o, [{ id, productId: p, qty }]);
        expect(await own(o)).toEqual([[null, null]]);
      }
    });
  });

  describe("the size cleared in the database after an answer: figures that agree with the rows, or none", () => {
    const clear = (p: string) =>
      w.prisma.product.update({ where: { id: p }, data: { unitsPerBox: null } });
    const rowsOut = async (productId: string) =>
      0 -
      (await w.prisma.stockMovement.findMany({ where: { productId, type: "SALE" } })).reduce(
        (sum, r) => sum + Number(r.quantity),
        0,
      );

    it.each(["as it is", "then cleared", "taken off the draft first"])(
      "10 singles, Pieces, back to draft, saved as 4 boxes of 12: placed 62 are out, cancelled 110 came back (%s)",
      async (how) => {
        const p = await product();
        const o = await place([{ productId: p, qty: 10 }]);
        await answer(p, "piece");
        await status(o, "DRAFT");
        if (how === "taken off the draft first")
          await save(o, [{ productId: await product(), qty: 1, unitPrice: 5 }], true);
        await save(o, [{ productId: p, boxes: 4, pieces: 0, qty: 48, unitPrice: 5 }], true);
        if (how === "then cleared") await clear(p);
        await status(o, "PENDING");
        const placed = [await own(o), await rowsOut(p)];
        await status(o, "CANCELLED");
        expect([placed, [await own(o), await rowsOut(p)]]).toEqual([
          [[[null, null]], -62],
          [[[null, null]], -110],
        ]);
      },
    );

    it("4 and 6 singles, Pieces, the 6 struck, to draft, saved as 4, placed, cancelled: every figure agrees with the rows", async () => {
      const p = await product();
      const o = await place([{ productId: p, qty: 4 }]);
      await save(o, [{ productId: p, qty: 6 }]);
      await answer(p, "piece");
      const six = await w.prisma.orderItem.findFirstOrThrow({ where: { orderId: o, qty: 6 } });
      await save(o, [{ id: six.id, productId: p, qty: 0, action: "CANCEL" }]);
      const seen = [[await own(o), await rowsOut(p)]];
      const next = async (step: Promise<unknown>) => {
        await step;
        seen.push([await own(o), await rowsOut(p)]);
      };
      await next(status(o, "DRAFT"));
      await next(save(o, [{ productId: p, qty: 4, unitPrice: 5 }], true));
      await next(status(o, "PENDING"));
      await next(status(o, "CANCELLED"));
      expect(seen).toEqual([
        [
          [
            [4, 1],
            [-66, 1],
          ],
          -62,
        ],
        [
          [
            [-44, 1],
            [-66, 1],
          ],
          -110,
        ],
        [[[-110, 1]], -110],
        [[[-62, 1]], -62],
        [[[-110, 1]], -110],
      ]);
    });
  });

  it('a struck-off line from before the release taken back on a bill, its pack cleared after "Boxes": both stay empty', async () => {
    const p = await product();
    const o = await place([{ productId: p, qty: 10 }]);
    const id = await lineOf(o);
    const line = await w.prisma.orderItem.update({
      where: { id },
      data: { status: "CANCELLED", outPieces: null, packAtSale: null },
    });
    await answer(p, "box");
    await w.prisma.product.update({ where: { id: p }, data: { unitsPerBox: null } });
    const back = await w.prisma.orderItem.update({ where: { id }, data: { status: "PENDING" } });
    await w.inTenant(() =>
      w.prisma.$transaction((tx) =>
        settleStockForEdit(
          { logger: new Logger("t"), tenantId: w.tenantId },
          tx,
          { id: o, status: "PENDING" },
          [line],
          [back],
          undefined,
          { notes: "EDIT" },
        ),
      ),
    );
    expect(await own(o)).toEqual([[null, null]]);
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

    it.each([false, true])(
      "free units move onto a line it hasn't written (by hand: %s)",
      async (hand) => {
        const p = await product();
        await place([{ productId: p, qty: 7 }], {}, false);
        const second = await place([{ productId: p, qty: 5 }], {}, false);
        await w.prisma.orderItem.updateMany({
          where: { productId: p },
          data: { promoFreeUnits: 1 },
        });
        // Sold in another category: the two lines stay apart.
        const cat = await w.prisma.trackedCategory.create({
          data: { tenantId: w.tenantId, name: `c${hand}` },
        });
        await w.prisma.orderItem.updateMany({
          where: { orderId: second },
          data: { trackedCategoryId: cat.id, categoryTaxType: "NONE", categoryTaxRate: 0 },
        });
        const buy5get1 = { id: "b", type: "BUY_N_GET_M", value: 1, minQty: 5, scope: "ALL" };
        const rules = jest.spyOn(w.orders, "loadActivePromotions").mockResolvedValue([buy5get1]);
        const lines = await merged(hand).finally(() => rules.mockRestore());
        expect(lines.map((l) => Number(l.promoFreeUnits)).sort()).toEqual([0, 2]);
        expect(lines.map((l) => [Number(l.outPieces), l.packAtSale]).sort()).toEqual([
          [5, 1],
          [7, 1],
        ]);
        await addsUp(p);
      },
    );

    it.each([
      ["proved by its rows: the sum is known", -10, [15, 15, 1]],
      ["not proved: neither is the sum", -8, [15, null, null]],
    ])("with a line sold before the release, %s", async (_name, quantity, out) => {
      const p = await product();
      const first = await place([{ productId: p, qty: 10 }], {}, false);
      await forget(first);
      await w.prisma.stockMovement.updateMany({
        where: { productId: p, type: "SALE" },
        data: { quantity },
      });
      await place([{ productId: p, qty: 5 }], {}, false);
      const [line] = await merged(false);
      const n = line.outPieces == null ? null : Number(line.outPieces);
      expect([Number(line.qty), n, line.packAtSale]).toEqual(out);
    });

    it.each([
      [false, "moved"],
      [true, "moved"],
      [false, "folded"],
      [true, "folded"],
    ])('"Boxes" saved at the same time (by hand: %s, line %s)', async (hand, kind) => {
      const [p, q] = [await product(), await product()];
      await place([{ productId: p, qty: 5 }], {}, false);
      await place([{ productId: kind === "moved" ? q : p, qty: 3 }], {}, false);
      await during(p, () => merged(hand));
      expect(await w.prisma.order.count({ where: { lineItems: { some: { productId: p } } } })).toBe(
        1,
      );
      const l = await w.prisma.orderItem.findFirstOrThrow({ where: { productId: p } });
      await save(l.orderId, [{ id: l.id, productId: p, qty: Number(l.qty) + 1 }]);
      // Folded, half of its rows stand under the other order's number: the next save can't check it any more.
      if (kind === "folded") expect(await own(l.orderId)).toEqual([[null, null]]);
      else await addsUpNow(p);
    });

    it('"Boxes" saved between the reads for two orders: both are counted the same way', async () => {
      const p = await product();
      const [a, b] = [
        await place([{ productId: p, qty: 5 }]),
        await place([{ productId: p, qty: 3 }]),
      ];
      const lines = await w.prisma.orderItem.findMany({
        where: { orderId: { in: [a, b] } },
        orderBy: { qty: "desc" },
      });
      let reads = 0;
      const { product: products, stockMovement } = w.prisma;
      const db = {
        product: products,
        stockMovement,
        $executeRaw: (...sql: [any]) => w.prisma.$executeRaw(...sql),
        auditLog: {
          findMany: async (what: any) => {
            if (++reads === 2) await answer(p, "box");
            return w.prisma.auditLog.findMany(what);
          },
        },
      };
      const folded = new Map([[lines[0].id, lines.map((l) => l.id)]]);
      await w.inTenant(() => mergeLineFigures(db, lines as never, folded));
      expect(await own(a)).toEqual([[8, 1]]);
    });

    it.each([
      [12, 11],
      [6, 5],
      [2, 1],
    ])(
      'singles, "Boxes" of %i, cleared, cut to 9 and to 8: a merged line is never filled from half of its rows',
      async (size, other) => {
        const p = await product();
        await place([{ productId: p, qty: other }], {}, false);
        await place([{ productId: p, qty: 10 }], {}, false);
        const [{ id, orderId }] = await merged(false);
        await answer(p, "box", 0, size);
        await w.prisma.product.update({ where: { id: p }, data: { unitsPerBox: null } });
        const seen: unknown[] = [];
        for (const qty of [9, 8]) {
          await save(orderId, [{ id, productId: p, qty }]);
          seen.push(...(await own(orderId)));
        }
        expect(seen).toEqual([
          [null, null],
          [null, null],
        ]);
        const found = await w.inTenant(() => nightlyFindings(w.prisma.forTenant(), w.tenantId));
        expect(found.filter((f) => f.id === orderId).map((f) => f.code)).not.toContain(
          "LINE_STOCK",
        );
      },
    );

    it("10 singles and 1 box of 12: the pieces add up, and with two sizes there is none", async () => {
      const p = await product();
      const first = await place([{ productId: p, qty: 10 }], {}, false);
      await forget(first);
      await answer(p, "piece");
      await place([{ productId: p, boxes: 1, pieces: 0, qty: 12 }], {}, false);
      const lines = await merged(false);
      expect(lines.reduce((n, l) => n + Number(l.outPieces), 0)).toBe(22);
      expect(lines.map((l) => l.packAtSale).sort()).toEqual(lines.length === 1 ? [null] : [1, 12]);
      await addsUp(p);
    });
  });
});
