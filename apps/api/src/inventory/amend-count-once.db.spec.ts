/**
 * W-3468, real Postgres: "Amend" opens a finished count with what is in stock now. A line nobody changes books nothing,
 * whatever happened since that count; a figure somebody types becomes the stock. DB lane.
 */
import { useCountDbHarness, CountWorld } from "./testing/count-db-harness";
import { describeDb } from "../common/testing/db-spec";

describeDb("W-3468: an amended count starts from what is in stock now", () => {
  const h = useCountDbHarness("amend-count-once.db.spec.ts");

  /** Monday's count: product 1 at `stock`, one line, committed. */
  const counted = async (label: string, line: Record<string, unknown>, stock = 100) => {
    const w = await h.seedCountWorld(label, 1, { stock, lines: false });
    await h.upsert(h.A, w, { productId: w.idOf(1), ...line });
    await h.commitSession(h.A, w);
    return w;
  };
  const amend = async (w: CountWorld): Promise<CountWorld> => {
    const s = await h.inTenant(h.A, w, () =>
      h.A.inventory.startStockCountSession({ amendsSessionId: w.sessionId }, { sub: w.userId }),
    );
    return { ...w, sessionId: s.id };
  };
  const stock = (w: CountWorld) => h.stockOfId(w.idOf(1));
  const detail = (w: CountWorld) =>
    h.inTenant(h.A, w, () => h.A.inventory.getStockCountSession(w.sessionId)) as Promise<any>;
  /** A correction by hand, through the Adjust door. */
  const adjust = (w: CountWorld, quantity: number, reason?: string, reasonNote?: string) =>
    h.inTenant(h.A, w, () =>
      h.A.inventory.recordAdjustment(
        { productId: w.idOf(1), quantity, reason, reasonNote } as any,
        w.userId,
      ),
    );
  /** A row another part of RouteFlow writes: the counter and its ADJUSTMENT row. */
  const systemRow = async (w: CountWorld, quantity: number, fields: Record<string, unknown>) => {
    const p = await h.A.prisma.product.update({
      where: { id: w.idOf(1) },
      data: { currentStock: { increment: quantity } },
    });
    await h.A.prisma.stockMovement.create({
      data: {
        tenantId: w.tenantId,
        productId: p.id,
        type: "ADJUSTMENT",
        quantity,
        stockAfter: p.currentStock,
        ...fields,
      } as any,
    });
  };

  /** Amend, do `between` while the copy is open, finish; then amend that one and finish it untouched: both figures. */
  const finish = async (w: CountWorld, between?: (a: CountWorld) => Promise<unknown>) => {
    const a = await amend(w);
    await between?.(a);
    await h.commitSession(h.A, a);
    const first = await stock(w);
    await h.commitSession(h.A, await amend(a));
    return [first, await stock(w)];
  };
  const type = (a: CountWorld, countedQty: number, more: Record<string, unknown> = {}) =>
    h.upsert(h.A, a, { productId: a.idOf(1), countedQty, mode: "REPLACE", ...more });
  const sell = (w: CountWorld, n: number) => h.sell(w.idOf(1), n);
  const lineOf = async (w: CountWorld) => (await detail(w)).lines[0];

  describe("a line nobody changes books nothing", () => {
    it("20 sold: 80, and amended again 80; the page gets the first count's figure", async () => {
      const w = await counted("sold", { countedQty: 100 });
      await sell(w, 20);
      let open: any;
      expect(
        await finish(w, async (a) => {
          open = await detail(a);
        }),
      ).toEqual([80, 80]);
      expect(Number(open.lines[0].countedQty)).toBe(80);
      expect(Number(open.lines[0].expectedQty)).toBe(80);
      expect(open.amendsSession.committedAt).toBeInstanceOf(Date);
      expect(Number(open.amendsSession.lines[0].countedQty)).toBe(100);
    });

    it("sale 20, bill 30, return 5, then 4 damaged while open: 111", async () => {
      const w = await counted("mixed", { countedQty: 100 });
      await sell(w, 20);
      await systemRow(w, 30, { type: "PURCHASE" });
      await systemRow(w, 5, { type: "RETURN" });
      expect(await finish(w, () => adjust(w, -4, "DAMAGED"))).toEqual([111, 111]);
    });

    it("5 more sold between two amendments: 75", async () => {
      const w = await counted("between", { countedQty: 100 });
      await sell(w, 20);
      const a = await amend(w);
      await h.commitSession(h.A, a);
      await sell(w, 5);
      expect(await finish(a)).toEqual([75, 75]);
    });

    it("a later count of 60, 5 sold: 55", async () => {
      const w = await counted("later", { countedQty: 100 });
      const later = await h.addSession(w, "Wednesday");
      await type(later, 60);
      await h.commitSession(h.A, later);
      await sell(w, 5);
      expect(await finish(w)).toEqual([55, 55]);
    });

    it('"add 4" on 10: 14; 3 sold while the copy is open: 11', async () => {
      const w = await counted("add", { countedQty: 4, mode: "ADD" }, 10);
      expect(await finish(w)).toEqual([14, 14]);
      const v = await counted("add-open", { countedQty: 4, mode: "ADD" }, 10);
      expect(await finish(v, () => sell(v, 3))).toEqual([11, 11]);
    });

    it("zero counted, bill of 50: 50", async () => {
      const w = await counted("zero", { countedQty: 0 });
      await systemRow(w, 50, { type: "PURCHASE" });
      expect(await finish(w)).toEqual([50, 50]);
    });

    it("120 counted as 5 boxes of 24, 27 sold: 93, without boxes and pieces", async () => {
      const w = await h.seedCountWorld("boxes", 1, { stock: 120, lines: false });
      await h.A.prisma.product.update({ where: { id: w.idOf(1) }, data: { unitsPerBox: 24 } });
      await h.upsert(h.A, w, { productId: w.idOf(1), boxes: 5, pieces: 0 });
      await h.commitSession(h.A, w);
      await sell(w, 27);
      let line: any;
      expect(
        await finish(w, async (a) => {
          line = await lineOf(a);
        }),
      ).toEqual([93, 93]);
      expect(line).toMatchObject({ mode: "REPLACE", boxes: null, pieces: null });
    });

    it("3 sold while the first count was open: 97", async () => {
      const w = await h.seedCountWorld("first-open", 1, { stock: 90, lines: false });
      await type(w, 100);
      await sell(w, 3);
      await h.commitSession(h.A, w);
      expect(await finish(w)).toEqual([97, 97]);
    });

    it("7 sold while the copy is open: 93", async () => {
      const w = await counted("open", { countedQty: 100 });
      expect(await finish(w, () => sell(w, 7))).toEqual([93, 93]);
    });

    it("5 damaged since: 95", async () => {
      const w = await counted("damaged", { countedQty: 100 });
      await adjust(w, -5, "DAMAGED");
      expect(await finish(w)).toEqual([95, 95]);
    });

    it("20 sold, Set count 75: 75", async () => {
      const w = await counted("set", { countedQty: 100 });
      await sell(w, 20);
      await h.inTenant(h.A, w, () =>
        h.A.inventory.countProduct(
          w.idOf(1),
          { mode: "SET", parts: [{ quantity: 75 }], reason: "COUNT_CORRECTION" } as any,
          w.userId,
        ),
      );
      expect(await stock(w)).toBe(75);
      expect(await finish(w)).toEqual([75, 75]);
    });

    it("10 really missing, booked as Count correction: 90", async () => {
      const w = await counted("missing", { countedQty: 100 });
      await adjust(w, -10, "COUNT_CORRECTION");
      expect(await finish(w)).toEqual([90, 90]);
    });

    it.each([
      ["a split into variants", 7, { reference: "VARIANT_ASSIGN-x", notes: "Split into variants" }],
      ["a stock file", 7, { reference: "x", notes: "Zoho stock sync" }],
      ["a box size set", 7, { reason: "OTHER", reasonNote: "Units per box set to 24" }],
      ["a voided supplier bill", -7, { reference: "B-1", notes: "Void of vendor bill B-1: 7" }],
      ["a sale's paper", -7, { reference: "x", notes: "Stock follows the sale: 7 out" }],
    ])("%s since stays", async (_, qty, fields) => {
      const w = await counted("system", { countedQty: 100 });
      await systemRow(w, qty, fields);
      expect(await finish(w)).toEqual([100 + qty, 100 + qty]);
    });

    it("105 sold: stock stays -5, also when only the cost is saved", async () => {
      const w = await counted("below", { countedQty: 100 });
      await sell(w, 105);
      expect(await finish(w)).toEqual([-5, -5]);
      // As the page sends it: a figure below zero is refused, so the cost goes out with "+0".
      const cost = { increment: true, unitCostOverride: 3 };
      expect(await finish(w, (a) => type(a, 0, cost))).toEqual([-5, -5]);
    });

    it("a cost alone after 20 sold: 80, and the cost is saved", async () => {
      const w = await counted("cost", { countedQty: 100 });
      await sell(w, 20);
      const saved = await finish(w, async (a) => {
        // The page sends the line's own figure with the cost.
        await type(a, Number((await lineOf(a)).countedQty), { unitCostOverride: 3 });
      });
      expect(saved).toEqual([80, 80]);
      const p = await h.A.prisma.product.findUniqueOrThrow({ where: { id: w.idOf(1) } });
      expect(Number(p.averageCost)).toBe(3);
    });
  });

  describe("guards: right before this change and after it", () => {
    it("5 damaged by mistake and put back: 100", async () => {
      const w = await counted("put-back", { countedQty: 100 });
      await adjust(w, -5, "DAMAGED");
      await adjust(w, 5, "COUNT_CORRECTION");
      expect(await finish(w)).toEqual([100, 100]);
    });

    it("a wrong -50, and a stock file sets 100: 100", async () => {
      const w = await counted("file", { countedQty: 100 });
      await adjust(w, -50, "COUNT_CORRECTION");
      await systemRow(w, 50, { reference: "x", notes: "Zoho stock sync" });
      expect(await finish(w)).toEqual([100, 100]);
    });

    it.each([90, 100])("20 sold, %i typed: that is the stock", async (n) => {
      const w = await counted("typed", { countedQty: 100 });
      await sell(w, 20);
      expect(await finish(w, (a) => type(a, n))).toEqual([n, n]);
    });

    it("a wrong -50, 100 typed: 100", async () => {
      const w = await counted("wrong", { countedQty: 100 });
      await adjust(w, -50, "COUNT_CORRECTION");
      expect(await finish(w, (a) => type(a, 100))).toEqual([100, 100]);
    });

    it("a wrong -50 and 20 sold, 80 typed: 80", async () => {
      const w = await counted("wrong-sold", { countedQty: 100 });
      await sell(w, 20);
      await adjust(w, -50, "COUNT_CORRECTION");
      expect(await finish(w, (a) => type(a, 80))).toEqual([80, 80]);
    });

    it("+50 by hand while the first count was open, 100 typed: 100", async () => {
      const w = await h.seedCountWorld("hand-open", 1, { stock: 50, lines: false });
      await type(w, 100);
      await adjust(w, 50, "COUNT_CORRECTION");
      await h.commitSession(h.A, w);
      expect(await stock(w)).toBe(150);
      expect(await finish(w, (a) => type(a, 100))).toEqual([100, 100]);
    });

    it("the line removed, the product added again as 78: 78", async () => {
      const w = await counted("again", { countedQty: 100 });
      await sell(w, 20);
      const again = async (a: CountWorld) => {
        await h.inTenant(h.A, a, () => h.A.inventory.removeStockCountLine(a.sessionId, a.idOf(1)));
        await type(a, 78);
      };
      expect(await finish(w, again)).toEqual([78, 78]);
    });
  });
});
