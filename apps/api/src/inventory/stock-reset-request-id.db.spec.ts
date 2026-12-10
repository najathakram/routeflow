/**
 * Row 562 S2b (decision 2026-12-10, R4 / gap G-a), real Postgres: the request id is the session id, so a retry names the
 * same reset and a stale half-finished reset never holds products for ever.
 *
 *  T8a same id and body after success: 200 alreadyCommitted, no new movement.
 *  T8b same id, another body: 409 RESET_REQUEST_ID_TAKEN, stock unchanged.
 *  T8  same id twice at once: one set of movements, the second 409 RESET_IN_PROGRESS {sessionId}.
 *  T8c the id names an open ordinary count: 409 TAKEN, that count's lines untouched.
 *  T8d the id names another business's session: 409 TAKEN, nothing read back, nothing written.
 *  T7  the seed fails in batch 2, then the same id: DISCARDED, 0 lines, then 409 TAKEN `nothingChanged: true`.
 *  G-a a discarded session that has movements: `nothingChanged: false`.
 *  Stale orphans (10 minutes without progress): the next reset finishes one with movements, discards one with none,
 *      and leaves an orphan whose scope the caller may not reset, listing it.
 */
import { describeDb } from "../common/testing/db-spec";
import { type CountWorld } from "./testing/count-db-harness";
import { ALL_PRODUCTS, useResetApplyHarness } from "./testing/stock-reset-db-helpers";

const SPEC = "stock-reset-request-id.db.spec";
const MINUTES = 60_000;

describeDb("Row 562 S2b - request id and stale orphans (real Postgres)", () => {
  const h = useResetApplyHarness(SPEC);
  const { admin, world, body, run, settle, sessions, movesOf, rowsOf, statusOf } = h;

  /** A reset that stopped after its seed: the marked OPEN session with every line, no movement. */
  async function orphan(label: string, n: number, opts: { applied?: number } = {}) {
    const w = await world(label, n);
    const dto = await body(w);
    const crash = jest
      .spyOn(h.A.inventory, "commitResetSession")
      .mockRejectedValueOnce(new Error("process died"));
    expect((await settle(run(w, dto))).ok).toBe(false);
    crash.mockRestore();
    // batch 1 landed for the first products of an earlier, interrupted run
    for (let i = 1; i <= (opts.applied ?? 0); i++) {
      await h.A.prisma.product.update({ where: { id: w.idOf(i) }, data: { currentStock: 0 } });
      await h.A.prisma.stockMovement.create({
        data: {
          tenantId: w.tenantId,
          productId: w.idOf(i),
          type: "ADJUSTMENT",
          quantity: -100,
          stockAfter: 0,
          reference: `STOCK_COUNT-${dto.requestId}`,
          performedById: w.userId,
        },
      });
    }
    return { w, dto };
  }
  /** Makes the session look `minutes` old: its row, its lines and its movements. */
  async function age(w: CountWorld, sessionId: string, minutes: number) {
    const at = new Date(Date.now() - minutes * MINUTES);
    await h.A.prisma.stockCountSession.update({
      where: { id: sessionId },
      data: { createdAt: at, startedAt: at },
    });
    await h.A.prisma.stockCountLine.updateMany({ where: { sessionId }, data: { createdAt: at } });
    await h.A.prisma.stockMovement.updateMany({
      where: { tenantId: w.tenantId, reference: `STOCK_COUNT-${sessionId}` },
      data: { createdAt: at },
    });
  }

  it("T8a the same id and body after success answers 200 alreadyCommitted and writes nothing", async () => {
    const w = await world("t8a", 2);
    const dto = await body(w);
    expect((await settle(run(w, dto))).ok).toBe(true);
    const before = (await movesOf(w, dto.requestId)).length;
    const again = await settle(run(w, dto));
    console.log(`T8a observed: ${JSON.stringify(again)} movements ${before}`);
    expect(again.ok && again.v).toMatchObject({ alreadyCommitted: true, applied: 0 });
    expect(await movesOf(w, dto.requestId)).toHaveLength(before);
  });

  it("T8b the same id with another body is 409 RESET_REQUEST_ID_TAKEN and stock stays", async () => {
    const w = await world("t8b", 2);
    const dto = await body(w);
    expect((await settle(run(w, dto))).ok).toBe(true);
    const other = { ...dto, target: { qty: 5 }, reason: "A different reason" };
    const r = await settle(run(w, other));
    console.log(`T8b observed: ${JSON.stringify(r.ok ? { ok: true, v: r.v } : r)}`);
    expect(r).toMatchObject({ ok: false, status: 409, code: "RESET_REQUEST_ID_TAKEN" });
    expect(await h.stockOfId(w.idOf(1))).toBe(0);
  });

  it("T8 the same id twice at once: one set of movements, the second is 409 RESET_IN_PROGRESS", async () => {
    const w = await world("t8", 3);
    const dto = await body(w);
    let release!: () => void;
    const hold = new Promise<void>((r) => (release = r));
    h.beforeCommit(() => hold);
    const first = settle(run(w, dto));
    // wait until the first request has created and seeded its session
    for (let i = 0; i < 100 && (await sessions(w)) < 2; i++)
      await new Promise((r) => setTimeout(r, 50));
    const second = await settle(run(w, dto));
    release();
    const firstDone = await first;
    console.log(`T8 observed: second=${JSON.stringify(second)} first=${firstDone.ok}`);
    expect(second).toMatchObject({ ok: false, status: 409, code: "RESET_IN_PROGRESS" });
    expect(second.ok === false && second.body.sessionId).toBe(dto.requestId);
    expect(firstDone.ok).toBe(true);
    expect(await movesOf(w, dto.requestId)).toHaveLength(3);
  });

  it("T8c an id that names an open ordinary count is 409 TAKEN and that count's lines are untouched", async () => {
    const w = await h.seedCountWorld("t8c", 2); // one OPEN count with a line per product
    const dto = await body(w, ALL_PRODUCTS, { requestId: w.sessionId });
    const lines = () => h.A.prisma.stockCountLine.count({ where: { sessionId: w.sessionId } });
    const r = await settle(run(w, dto));
    console.log(`T8c observed: ${JSON.stringify(r)} lines=${await lines()}`);
    expect(r).toMatchObject({ ok: false, status: 409, code: "RESET_REQUEST_ID_TAKEN" });
    expect(await lines()).toBe(2);
    expect((await statusOf(w.sessionId)) as string).toBe("OPEN");
    expect(await rowsOf(w, "stock-count.reset.started")).toHaveLength(0);
  });

  it("T8d an id that names another business's session is 409 TAKEN, nothing is written", async () => {
    const mine = await world("t8d", 2);
    const theirs = await h.seedCountWorld("t8d-other", 1);
    const dto = await body(mine, ALL_PRODUCTS, { requestId: theirs.sessionId });
    const before = await sessions(mine);
    const r = await settle(run(mine, dto));
    console.log(`T8d observed: ${JSON.stringify(r)}`);
    expect(r).toMatchObject({ ok: false, status: 409, code: "RESET_REQUEST_ID_TAKEN" });
    expect(await sessions(mine)).toBe(before);
    expect(await h.stockOfId(mine.idOf(1))).toBe(100);
    expect(await statusOf(theirs.sessionId)).toBe("OPEN");
  });

  it("T7 a seed that fails in batch 2 discards the session; the same id is then TAKEN with nothingChanged true", async () => {
    const w = await world("t7", 205);
    const dto = await body(w);
    const original = h.A.prisma.tenantTransaction.bind(h.A.prisma) as any;
    let calls = 0;
    jest.spyOn(h.A.prisma, "tenantTransaction").mockImplementation(((fn: any, o?: any) => {
      calls += 1;
      // call 1 = the marked create, 2 = seed batch 1, 3 = seed batch 2
      if (calls === 3) return Promise.reject(new Error("seed batch 2 failed"));
      return original(fn, o);
    }) as any);
    const first = await settle(run(w, dto));
    jest.restoreAllMocks();
    const lines = await h.A.prisma.stockCountLine.count({ where: { sessionId: dto.requestId } });
    const retry = await settle(run(w, dto));
    console.log(
      `T7 observed: first=${JSON.stringify(first.ok ? "ok" : first)} status=${await statusOf(dto.requestId)} lines=${lines} retry=${JSON.stringify(retry.ok ? "ok" : retry)}`,
    );
    expect(first.ok).toBe(false);
    expect(await statusOf(dto.requestId)).toBe("DISCARDED");
    expect(lines).toBe(0);
    expect(retry).toMatchObject({ ok: false, status: 409, code: "RESET_REQUEST_ID_TAKEN" });
    expect(retry.ok === false && retry.body.nothingChanged).toBe(true);
    expect(await h.stockOfId(w.idOf(1))).toBe(100);
  });

  it("G-a a discarded session that has movements says nothingChanged false", async () => {
    const { w, dto } = await orphan("ga", 2, { applied: 2 });
    await h.A.prisma.stockCountSession.update({
      where: { id: dto.requestId },
      data: { status: "DISCARDED", discardedAt: new Date() },
    });
    const r = await settle(run(w, dto));
    console.log(`G-a observed: ${JSON.stringify(r)}`);
    expect(r).toMatchObject({ ok: false, status: 409, code: "RESET_REQUEST_ID_TAKEN" });
    expect(r.ok === false && r.body.nothingChanged).toBe(false);
  });

  /** A product the orphan does not hold, and the chosen-scope body for it (so the orphan's products stay out of the token). */
  async function freeChosen(w: CountWorld, tag: string) {
    const id = `${w.tenantId.slice(0, 8)}-${tag}`;
    await h.A.prisma.product.create({
      data: {
        id,
        name: "Free " + tag,
        unit: "ea",
        pricePerUnit: 1,
        currentStock: 4,
        tenantId: w.tenantId,
      },
    });
    return {
      scope: { kind: "chosen", categories: [], includeUncategorized: false, productIds: [id] },
      target: { qty: 0 },
      includeInactive: false,
    };
  }

  it("a stale orphan with no movement is discarded by the next reset and its products are free", async () => {
    const { w, dto: old } = await orphan("so1", 3);
    await age(w, old.requestId, 11);
    const r = await settle(run(w, await body(w, await freeChosen(w, "so1f"))));
    console.log(`stale-none observed: ${JSON.stringify(r.ok ? r.v.staleResets : r)}`);
    expect(await statusOf(old.requestId)).toBe("DISCARDED");
    expect(await h.A.prisma.stockCountLine.count({ where: { sessionId: old.requestId } })).toBe(0);
    expect(r.ok && r.v.staleResets).toEqual([{ sessionId: old.requestId, result: "DISCARDED" }]);
    const all = await settle(run(w, await body(w)));
    expect(all.ok && all.v.applied).toBe(3); // the orphan no longer holds them
  });

  it("a stale orphan with movements is finished by the next reset: one movement per product", async () => {
    const { w, dto: old } = await orphan("so2", 3, { applied: 1 });
    await age(w, old.requestId, 11);
    const r = await settle(run(w, await body(w, await freeChosen(w, "so2f"))));
    console.log(`stale-moves observed: ${JSON.stringify(r.ok ? r.v.staleResets : r)}`);
    expect(await statusOf(old.requestId)).toBe("COMMITTED");
    expect(await movesOf(w, old.requestId)).toHaveLength(3);
    expect(r.ok && r.v.staleResets).toEqual([{ sessionId: old.requestId, result: "FINISHED" }]);
  });

  it("an orphan that is not stale yet is left alone and its products stay held", async () => {
    const { w, dto: old } = await orphan("so3", 2);
    await age(w, old.requestId, 9);
    const r = await settle(run(w, await body(w)));
    expect(await statusOf(old.requestId)).toBe("OPEN");
    expect(r.ok).toBe(false); // every product is still held by the orphan's count: nothing to reset
  });

  it("an operator's reset leaves an admin's All orphan alone and lists it", async () => {
    const { w, dto: old } = await orphan("so4", 2);
    await age(w, old.requestId, 11);
    const op = admin(w, { role: "OPERATOR" });
    const dto = await body(w, await freeChosen(w, "so4f"));
    const r = await settle(run(w, dto, op));
    console.log(`stale-role observed: ${JSON.stringify(r.ok ? r.v.staleResets : r)}`);
    expect(await statusOf(old.requestId)).toBe("OPEN");
    expect(r.ok && r.v.staleResets).toEqual([{ sessionId: old.requestId, result: "LEFT" }]);
    expect(r.ok && r.v.applied).toBe(1);
  });
});
