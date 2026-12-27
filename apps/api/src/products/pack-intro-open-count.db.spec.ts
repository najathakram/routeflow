/**
 * W-2213 (real Postgres, throwaway `qa-*` tenants): a first box size on a product that is on an open stock count. The size
 * and the count both save, and the count posts to what was counted, also when the two are saved at the same moment.
 */
import { MovementType, Prisma } from "@prisma/client";
import { describeDb } from "../common/testing/db-spec";
import { type CountWorld, useCountDbHarness } from "../inventory/testing/count-db-harness";
import { applyStockMovements } from "../inventory/stock-movements";
import { applyPackIntroduction } from "./pack-intro-apply";
import { plainOrder } from "./testing/plain-order";

describeDb("W-2213: a first box size and an open count", () => {
  const h = useCountDbHarness("pack-intro-open-count.db.spec.ts");

  /** 20 boxes of 5 came in at 50.00 and 8 went out: 12 on hand. The open line says `counted` of 12. */
  async function world(label: string, counted?: number): Promise<{ w: CountWorld; id: string }> {
    const w = await h.seedCountWorld(label, 1, { stock: 0, lines: false });
    const id = w.idOf(1);
    const unitCost = new Prisma.Decimal(50);
    await h.A.prisma.product.update({
      where: { id },
      data: { averageCost: null, pricePerUnit: 55 },
    });
    const reference = await plainOrder(h.A.prisma, w.tenantId, id, 8);
    await h.inTenant(h.A, w, () =>
      h.A.prisma.tenantTransaction((tx) =>
        applyStockMovements(tx as any, w.tenantId, [
          {
            productId: id,
            type: MovementType.PURCHASE,
            quantity: 20,
            unitCost,
            average: { receive: unitCost },
          },
          { productId: id, type: MovementType.SALE, quantity: -8, average: "keep", reference },
        ]),
      ),
    );
    if (counted != null) await h.addLegacyLine(w, id, counted, 12);
    return { w, id };
  }
  const answer = (
    w: CountWorld,
    id: string,
    sold: "box" | "piece",
    hand: "box" | "piece",
    whileOpen?: (pid: number) => Promise<void>,
  ) =>
    h.inTenant(h.B, w, () =>
      h.B.prisma.tenantTransaction(
        async (tx) => {
          const data: Record<string, unknown> = { unitsPerBox: 5 };
          await applyPackIntroduction(tx as any, {
            tenantId: w.tenantId,
            productId: id,
            from: null,
            to: 5,
            reading: sold,
            receivedReading: "box",
            handReading: hand,
            data,
            actorId: null,
          });
          await tx.product.update({ where: { id }, data });
          await whileOpen?.(await pidOf(tx));
        },
        { timeout: 30_000, maxWait: 15_000 },
      ),
    );
  const line = async (w: CountWorld) => {
    const l = await h.A.prisma.stockCountLine.findFirstOrThrow({
      where: { sessionId: w.sessionId },
    });
    return [Number(l.countedQty), Number(l.expectedQty)];
  };
  const pidOf = async (tx: any) =>
    (await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`)[0].pid as number;

  it("PI-23: 90 pieces counted, box / piece / by hand piece: 92, the line is 90 of 92 and posts to 90", async () => {
    const { w, id } = await world("pi23", 90);
    await answer(w, id, "piece", "piece");
    expect(await h.stockOfId(id)).toBe(92);
    expect(await line(w)).toEqual([90, 92]);
    await h.commitSession(h.A, w);
    expect(await h.stockOfId(id)).toBe(90);
  });

  it("PI-24: 11 boxes counted, Boxes for all: 60, the line is 55 of 60 and posts to 55", async () => {
    const { w, id } = await world("pi24", 11);
    await h.A.prisma.stockCountLine.updateMany({
      where: { sessionId: w.sessionId },
      data: { boxes: 0, pieces: 11, unitCostOverride: 50 },
    });
    await answer(w, id, "box", "box");
    expect(await h.stockOfId(id)).toBe(60);
    expect(await line(w)).toEqual([55, 60]);
    const l = await h.A.prisma.stockCountLine.findFirstOrThrow({
      where: { sessionId: w.sessionId },
    });
    expect([l.boxes, l.pieces, Number(l.unitCostOverride)]).toEqual([null, null, 10]);
    await h.commitSession(h.A, w);
    expect(await h.stockOfId(id)).toBe(55);
  });

  it("PI-25: the count is posted while the answer is being saved: it posts to 90", async () => {
    const { w, id } = await world("pi25", 90);
    let posting: Promise<unknown> | undefined;
    await answer(w, id, "piece", "piece", async (pid) => {
      posting = h.commitSession(h.A, w);
      posting.catch(() => undefined);
      expect(await h.sawLockWait(pid)).toBe(true);
    });
    await posting;
    expect(await h.stockOfId(id)).toBe(90);
  });

  it("PI-26: the count is retyped while the answer is being saved: it expects 92, not 12", async () => {
    const { w, id } = await world("pi26", 90);
    let typing: Promise<unknown> | undefined;
    await answer(w, id, "piece", "piece", async (pid) => {
      typing = h.upsert(h.A, w, { productId: id, countedQty: 88 });
      typing.catch(() => undefined);
      expect(await h.sawLockWait(pid)).toBe(true);
    });
    await typing;
    expect(await line(w)).toEqual([88, 92]);
    await h.commitSession(h.A, w);
    expect(await h.stockOfId(id)).toBe(88);
  });

  it("PI-26b: the product is added to a count while the answer is being saved: it expects 92", async () => {
    const { w, id } = await world("pi26b");
    let adding: Promise<unknown> | undefined;
    await answer(w, id, "piece", "piece", async (pid) => {
      adding = h.upsert(h.A, w, { productId: id, countedQty: 90 });
      adding.catch(() => undefined);
      expect(await h.sawLockWait(pid)).toBe(true);
    });
    await adding;
    expect(await line(w)).toEqual([90, 92]);
  });
});
