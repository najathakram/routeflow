/**
 * W-3467, real Postgres: a scan and a variant split count once when the answer is lost and the same request is sent
 * again, and two people counting one product both count. Every write goes through the route's own body check
 * (the global pipe) and the controller, so a refusal here is the refusal a person gets. DB lane.
 */
import { randomUUID } from "crypto";
import { useCountDbHarness, CountWorld, Services } from "./testing/count-db-harness";
import { InventoryController } from "./inventory.controller";
import { UpsertStockCountLineDto } from "./dto/stock-count-session.dto";
import { VariantAssignDto } from "./dto/variant-assign.dto";
import { buildGlobalValidationPipe } from "../common/global-validation-pipe";
import { IdempotencyService } from "../common/idempotency.service";
import { describeDb } from "../common/testing/db-spec";

describeDb("W-3467: a scan and a split count once", () => {
  const h = useCountDbHarness("count-once.db.spec.ts");
  const pipe = buildGlobalValidationPipe();
  const door = (s: Services) =>
    new InventoryController(s.inventory, null as never, null as never, null as never);

  beforeAll(() => {
    // The global CommonModule provides it in the app; the harness has none, which is "no key guard".
    for (const s of [h.A, h.B]) (s.inventory as any).idempotency = new IdempotencyService();
  });

  /** One PUT of a count line, as the page sends it. */
  const put = (w: CountWorld, body: Record<string, unknown>, key?: string, s = h.A, i = 1) =>
    h.inTenant(s, w, async () => {
      const dto = await pipe.transform(
        { productId: w.idOf(i), ...body },
        { type: "body", metatype: UpsertStockCountLineDto },
      );
      return (await door(s).upsertStockCountLine(w.sessionId, dto, { sub: w.userId }, key)) as any;
    });
  const scan = (n: number, more: Record<string, unknown> = {}) => ({
    countedQty: n,
    increment: true,
    ...more,
  });
  const lineOf = (w: CountWorld, i = 1) =>
    h.A.prisma.stockCountLine.findUnique({
      where: { sessionId_productId: { sessionId: w.sessionId, productId: w.idOf(i) } },
    });
  const counted = async (w: CountWorld) => {
    const line = await lineOf(w);
    return line && Number(line.countedQty);
  };
  const empty = (label: string, n = 1) => h.seedCountWorld(label, n, { lines: false });
  const on = (label: string, qty: number) => h.seedCountWorld(label, 1, { counted: () => qty });

  describe("the count line", () => {
    it.each(["REPLACE", "ADD"])("+1 sent twice with one key counts 1 (mode %s)", async (mode) => {
      const w = await empty(`twice-${mode.toLowerCase()}`);
      const key = randomUUID();
      const first = await put(w, scan(1, { mode }), key);
      const again = await put(w, scan(1, { mode }), key);
      expect(await counted(w)).toBe(1);
      expect([first.created, again.created]).toEqual([true, true]);
      expect(Number(again.countedQty)).toBe(1);
    });

    it("+1 twice at the same instant with one key counts 1", async () => {
      const w = await on("instant", 5);
      const key = randomUUID();
      await Promise.all([put(w, scan(1), key, h.A), put(w, scan(1), key, h.B)]);
      expect(await counted(w)).toBe(6);
    });

    it("a total of 50, a colleague's +3, the 50 again with its key: 53, and the key holds for days", async () => {
      const w = await empty("total");
      const key = randomUUID();
      await put(w, { countedQty: 50 }, key);
      await put(w, scan(3), randomUUID(), h.B);
      await h.pool.query(`UPDATE "IdempotencyKey" SET "createdAt" = now() - interval '3 days'
        WHERE "createdAt" > now() - interval '1 minute'`);
      const again = await put(w, { countedQty: 50 }, key);
      expect(await counted(w)).toBe(53);
      expect(Number(again.countedQty)).toBe(53);
    });

    it("the same key with another body is another count", async () => {
      const w = await empty("body");
      const key = randomUUID();
      await put(w, scan(1), key);
      await put(w, scan(2), key);
      expect(await counted(w)).toBe(3);
    });

    it("no key: every request counts, as before", async () => {
      const w = await empty("nokey");
      await put(w, scan(1));
      await put(w, scan(1));
      expect(await counted(w)).toBe(2);
    });

    it("+10 and +6 on 5 at the same instant: 21, 20 times", async () => {
      const w = await on("both", 5);
      const seen: unknown[] = [];
      for (let n = 0; n < 20; n += 1) {
        await put(w, { countedQty: 5 });
        await Promise.all([put(w, scan(10), undefined, h.A), put(w, scan(6), undefined, h.B)]);
        seen.push(await counted(w));
      }
      expect(seen).toEqual(Array(20).fill(21));
    });

    it("two first scans of one product at the same instant: one line, both counted, one says created", async () => {
      const w = await empty("first");
      const both = await Promise.allSettled([
        put(w, scan(1), randomUUID(), h.A),
        put(w, scan(1), randomUUID(), h.B),
      ]);
      expect(both.map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
      expect(both.map((r: any) => r.value.created).sort()).toEqual([false, true]);
      expect(await counted(w)).toBe(2);
    });

    it.each([
      ["mode", { mode: "ADD" }],
      ["cost", { unitCostOverride: 3 }],
    ])(
      "only the %s (+0) keeps a colleague's scans and the time of the figure",
      async (_n, more) => {
        const w = await on(`only-${_n}`, 15);
        await put(w, scan(6), undefined, h.B);
        const before = await lineOf(w);
        await h.sell(w.idOf(1), 4);
        await put(w, scan(0, more), randomUUID());
        const after = await lineOf(w);
        expect(Number(after!.countedQty)).toBe(21);
        expect(after!.updatedAt).toEqual(before!.updatedAt);
        expect(Number(after!.expectedQty)).toBe(Number(before!.expectedQty));
        expect(after).not.toMatchObject({ mode: "REPLACE", unitCostOverride: null });
      },
    );

    it.each([0, -1])("%i on a line that is gone makes no line and says so", async (n) => {
      const w = await empty(`gone${n + 1}`, 2);
      await put(w, { countedQty: 5 }, undefined, h.A, 2);
      const answer = await put(w, scan(n, { mode: "REPLACE" }), randomUUID());
      expect(answer).toMatchObject({ gone: true, created: false, productId: w.idOf(1) });
      // Today's page reads these two off every answer.
      expect(Number(answer.expectedQty)).toBe(100);
      expect(Number(answer.product.averageCost)).toBe(2);
      expect(await lineOf(w)).toBeNull();
      await h.commitSession(h.A, w);
      expect(await h.stockOfId(w.idOf(1))).toBe(100);
    });

    it("a typed 0 on a new product still makes a line of 0", async () => {
      const w = await empty("zero");
      expect(await put(w, { countedQty: 0 })).toMatchObject({ created: true });
      expect(await counted(w)).toBe(0);
    });

    it("-1 on a line of 2 leaves 1, and a minus larger than the line changes nothing", async () => {
      const w = await on("minus", 2);
      await put(w, scan(-1), randomUUID());
      expect(await counted(w)).toBe(1);
      const answer = await put(w, scan(-5), randomUUID());
      expect(Number(answer.countedQty)).toBe(1);
      expect(await counted(w)).toBe(1);
    });

    it("line of 4, I scan 6, a colleague types 4, I undo: 4 stays, and so does its time", async () => {
      const w = await on("typed-after", 4);
      await put(w, scan(6), randomUUID());
      await put(w, { countedQty: 4 }, randomUUID(), h.B);
      const before = await lineOf(w);
      const answer = await put(w, scan(-6), randomUUID());
      expect(Number(answer.countedQty)).toBe(4);
      expect(await lineOf(w)).toEqual(before);
    });

    describe("no key (the count page before batch 14): as before W-3467", () => {
      it.each([1, 2])("+0 on a new product, %i on the count: a line of 0, stock 0", async (n) => {
        const w = await empty(`zero-scan${n}`, 2);
        if (n === 2) await put(w, { countedQty: 5 }, undefined, h.A, 2);
        expect(Number((await put(w, scan(0, { mode: "REPLACE" }))).countedQty)).toBe(0);
        expect(await counted(w)).toBe(0);
        await h.commitSession(h.A, w);
        expect(await h.stockOfId(w.idOf(1))).toBe(0);
        expect(await h.stockOfId(w.idOf(2))).toBe(n === 2 ? 5 : 100);
      });

      it("+0 on a line moves its time", async () => {
        const w = await on("zero-time", 5);
        const before = await lineOf(w);
        await put(w, scan(0));
        expect((await lineOf(w))!.updatedAt.getTime()).toBeGreaterThan(before!.updatedAt.getTime());
      });

      // The page puts the Undo in place of the scan that waits behind the first one.
      it.each([
        ["was saved", true, 6],
        ["failed", false, 5],
      ])("line of 5, scan, scan, undo, the first send %s: refused", async (_n, saved, left) => {
        const w = await on(`undo-${left}`, 5);
        if (saved) await put(w, scan(1));
        const refused: any = await put(w, scan(-1)).catch((e) => e);
        expect(refused.getResponse?.()).toEqual({
          statusCode: 400,
          error: "Bad Request",
          message: ["countedQty must not be less than 0"],
        });
        expect(await counted(w)).toBe(left);
      });

      it("a minus on a line that is gone is refused and makes none", async () => {
        const w = await empty("minus-gone");
        await expect(put(w, scan(-1))).rejects.toMatchObject({ status: 400 });
        expect(await lineOf(w)).toBeNull();
      });
    });

    it("a minus on a boxed line shows the boxes of the result", async () => {
      const w = await empty("boxed");
      await h.A.prisma.product.update({ where: { id: w.idOf(1) }, data: { unitsPerBox: 12 } });
      await put(w, { boxes: 2, pieces: 0 });
      await put(w, scan(-1), randomUUID());
      const { countedQty, boxes, pieces } = (await lineOf(w))!;
      expect([Number(countedQty), boxes, pieces]).toEqual([23, 1, 11]);
    });

    it("a typed total of -1 is refused", async () => {
      const w = await on("typed", 2);
      await expect(put(w, { countedQty: -1 })).rejects.toMatchObject({ status: 400 });
      expect(await counted(w)).toBe(2);
    });

    describe("undo of my first scan (removeWhenEmpty)", () => {
      const undo = scan(-1, { removeWhenEmpty: true });

      it("a colleague's 6 stay", async () => {
        const w = await empty("undo6");
        await put(w, scan(1));
        await put(w, scan(6), undefined, h.B);
        await put(w, undo, randomUUID());
        expect(await counted(w)).toBe(6);
      });

      it("nobody else scanned: the line goes, also when the undo is sent again, and the commit leaves the stock", async () => {
        const w = await empty("undo1", 2);
        await put(w, { countedQty: 5 }, undefined, h.A, 2);
        await put(w, scan(1));
        const key = randomUUID();
        expect(await put(w, undo, key)).toMatchObject({ gone: true });
        expect(await put(w, undo, key)).toMatchObject({ gone: true });
        expect(await lineOf(w)).toBeNull();
        await h.commitSession(h.A, w);
        expect(await h.stockOfId(w.idOf(1))).toBe(100);
      });

      it("a typed 0 stays 0", async () => {
        const w = await empty("undo0");
        await put(w, { countedQty: 0 });
        await put(w, undo, randomUUID());
        expect(await counted(w)).toBe(0);
      });
    });

    it("the same key after the count was finished: no error, no change", async () => {
      const w = await empty("finished");
      const key = randomUUID();
      await put(w, scan(7), key);
      await h.commitSession(h.B, w);
      const again = await put(w, scan(7), key);
      expect(Number(again.countedQty)).toBe(7);
      expect(await h.stockOfId(w.idOf(1))).toBe(7);
      await expect(put(w, scan(7), randomUUID())).rejects.toMatchObject({ status: 400 });
    });
  });

  describe("the variant split", () => {
    let families: string[] = [];
    afterEach(async () => {
      // The harness removes a tenant's products in one statement: untie them first.
      await h.A.prisma.product.updateMany({
        where: { tenantId: { in: families } },
        data: { parentProductId: null },
      });
      families = [];
    });

    const family = async (label: string) => {
      const w = await empty(label, 3);
      families.push(w.tenantId);
      await h.A.prisma.product.updateMany({
        where: { id: { in: [w.idOf(2), w.idOf(3)] } },
        data: { parentProductId: w.idOf(1), currentStock: 0 },
      });
      return w;
    };
    const split = (w: CountWorld, a: number, b: number, key?: string, s = h.A) =>
      h.inTenant(s, w, async () => {
        const dto = await pipe.transform(
          {
            parentProductId: w.idOf(1),
            assignments: [
              { productId: w.idOf(2), qty: a },
              { productId: w.idOf(3), qty: b },
            ],
          },
          { type: "body", metatype: VariantAssignDto },
        );
        return door(s).assignToVariants(dto, { id: w.userId }, key);
      });
    const stocks = (w: CountWorld) => Promise.all([1, 2, 3].map((i) => h.stockOfId(w.idOf(i))));

    it("12 split into two, both requests at the same instant: 12 leave the parent once", async () => {
      const w = await family("same");
      const key = randomUUID();
      const [a, b] = await Promise.all([split(w, 5, 7, key, h.A), split(w, 5, 7, key, h.B)]);
      expect(await stocks(w)).toEqual([88, 5, 7]);
      expect(b).toEqual(a);
    });

    it("sent again after the first was saved: the first answer, nothing moves", async () => {
      const w = await family("later");
      const key = randomUUID();
      const first = await split(w, 5, 7, key);
      expect(await split(w, 5, 7, key)).toEqual(first);
      expect(await stocks(w)).toEqual([88, 5, 7]);
    });

    it("two different splits one after another both count, also under one key; no key: as before", async () => {
      const w = await family("two");
      const key = randomUUID();
      await split(w, 5, 7, key);
      await split(w, 1, 2, key);
      expect(await stocks(w)).toEqual([85, 6, 9]);
      await split(w, 1, 2);
      await split(w, 1, 2);
      expect(await stocks(w)).toEqual([79, 8, 13]);
    });
  });
});
