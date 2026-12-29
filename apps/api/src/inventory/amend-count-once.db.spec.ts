/**
 * W-3468, real Postgres: "Amend" copies a finished count without booking it twice. Goods that moved since the count stay
 * moved, a correction by hand since then is taken back as before, and pieces booked off as damaged stay off. DB lane.
 */
import { useCountDbHarness, CountWorld } from "./testing/count-db-harness";
import { describeDb } from "../common/testing/db-spec";

describeDb("W-3468: an amended count doesn't book an untouched line again", () => {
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

  it("counted 100, 20 sold, amended: 80, and amended again: 80", async () => {
    const w = await counted("sold", { countedQty: 100 });
    await h.sell(w.idOf(1), 20);
    const a = await amend(w);
    await h.commitSession(h.A, a);
    expect(await stock(w)).toBe(80);
    await h.commitSession(h.A, await amend(a));
    expect(await stock(w)).toBe(80);
  });

  it('"add 4" on 10 is copied as the total 14, without boxes, and nothing is added again', async () => {
    const w = await counted("add", { countedQty: 4, mode: "ADD" }, 10);
    const a = await amend(w);
    const [line] = (await detail(a)).lines;
    await h.commitSession(h.A, a);
    expect(await stock(w)).toBe(14);
    expect({ ...line, countedQty: Number(line.countedQty) }).toMatchObject({
      mode: "REPLACE",
      countedQty: 14,
      boxes: null,
      pieces: null,
    });
  });

  it.each([
    ["Count correction", "COUNT_CORRECTION", undefined],
    ["Other", "OTHER", "typed by mistake"],
    ["no reason", undefined, undefined],
  ])("a wrong correction of -50 since (%s) is taken back: 100", async (_, reason, note) => {
    const w = await counted("wrong", { countedQty: 100 });
    await adjust(w, -50, reason, note);
    await h.commitSession(h.A, await amend(w));
    expect(await stock(w)).toBe(100);
  });

  it("20 sold and that wrong correction: 80, and the first count amended a second time: still 80", async () => {
    const w = await counted("both", { countedQty: 100 });
    await h.sell(w.idOf(1), 20);
    await adjust(w, -50, "COUNT_CORRECTION");
    const a = await amend(w);
    await h.commitSession(h.A, a);
    expect(await stock(w)).toBe(80);
    await h.commitSession(h.A, await amend(a));
    expect(await stock(w)).toBe(80);
    await h.commitSession(h.A, await amend(w));
    expect(await stock(w)).toBe(80);
  });

  it("5 damaged since stay off, and the review is told", async () => {
    const w = await counted("damaged", { countedQty: 100 });
    await adjust(w, -5, "DAMAGED");
    const a = await amend(w);
    const [line] = (await detail(a)).lines;
    await h.commitSession(h.A, a);
    expect(await stock(w)).toBe(95);
    expect(JSON.stringify(line.bookedOff)).toBe('{"DAMAGED":"5"}');
  });

  it("a line somebody types again takes today's stock as its start: 90, and the note goes", async () => {
    const w = await counted("typed", { countedQty: 100 });
    await h.sell(w.idOf(1), 20);
    await adjust(w, -5, "DAMAGED");
    const a = await amend(w);
    await h.upsert(h.A, a, { productId: w.idOf(1), countedQty: 90 });
    const [line] = (await detail(a)).lines;
    await h.commitSession(h.A, a);
    expect(await stock(w)).toBe(90);
    expect(line.bookedOff).toBeUndefined();
  });

  it("a sale while the copy is open still counts", async () => {
    const w = await counted("open", { countedQty: 100 });
    const a = await amend(w);
    await h.sell(w.idOf(1), 7);
    await h.commitSession(h.A, a);
    expect(await stock(w)).toBe(93);
  });

  it("a sale while the FIRST count was open is not booked back", async () => {
    const w = await h.seedCountWorld("first-open", 1, { stock: 90, lines: false });
    await h.upsert(h.A, w, { productId: w.idOf(1), countedQty: 100 });
    await h.sell(w.idOf(1), 3);
    await h.commitSession(h.A, w);
    expect(await stock(w)).toBe(97);
    await h.commitSession(h.A, await amend(w));
    expect(await stock(w)).toBe(97);
  });

  it("a later count of the product stands: 60", async () => {
    const w = await counted("later", { countedQty: 100 });
    const later = await h.addSession(w, "Wednesday");
    await h.upsert(h.A, later, { productId: w.idOf(1), countedQty: 60 });
    await h.commitSession(h.A, later);
    await h.commitSession(h.A, await amend(w));
    expect(await stock(w)).toBe(60);
  });

  it.each([
    ["a split into variants", 7, { reference: "VARIANT_ASSIGN-x", notes: "Split into variants" }],
    ["a stock file", 7, { reference: "x", notes: "Zoho stock sync" }],
    ["a voided supplier bill", -7, { reference: "B-1", notes: "Void of vendor bill B-1: 7" }],
    ["a sale's paper", -7, { reference: "x", notes: "Stock follows the sale: 7 out" }],
    ["a box size set", 7, { reason: "OTHER", reasonNote: "Units per box set to 24" }],
  ])("%s since is not a correction by hand: it stays", async (_, qty, fields) => {
    const w = await counted("system", { countedQty: 100 });
    await systemRow(w, qty, fields);
    await h.commitSession(h.A, await amend(w));
    expect(await stock(w)).toBe(100 + qty);
  });
});
