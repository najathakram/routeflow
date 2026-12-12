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

  it("T8 simultaneous: two requests with the same id both pass the id check; the loser is 409 IN_PROGRESS, never TAKEN", async () => {
    const w = await world("t8sim", 3);
    const dto = await body(w);
    // hold both requests just before the create, so each has already passed the id check (the double-click window)
    const original = h.A.inventory.startStockCountSession.bind(h.A.inventory);
    let arrived = 0;
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    jest.spyOn(h.A.inventory, "startStockCountSession").mockImplementation(async (...a: any[]) => {
      arrived += 1;
      if (arrived === 2) open();
      await gate;
      return (original as any)(...a);
    });
    const [a, b] = await Promise.all([settle(run(w, dto)), settle(run(w, dto))]);
    jest.restoreAllMocks();
    console.log(`T8sim observed: ${JSON.stringify([a.ok ? "ok" : a.code, b.ok ? "ok" : b.code])}`);
    const results = [a, b];
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    const loser = results.find((r) => !r.ok)!;
    expect(loser).toMatchObject({ ok: false, status: 409, code: "RESET_IN_PROGRESS" });
    expect(loser.ok === false && loser.body.sessionId).toBe(dto.requestId);
    expect(await movesOf(w, dto.requestId)).toHaveLength(3);
  });

  it("R4 a stale session with no movement: the same id's retry DISCARDS it (then TAKEN, nothing changed)", async () => {
    const { w, dto } = await orphan("r4a", 3);
    await age(w, dto.requestId, 11);
    const r = await settle(run(w, dto));
    console.log(
      `R4a observed: ${JSON.stringify(r.ok ? { ok: true, v: r.v } : r)} status=${await statusOf(dto.requestId)}`,
    );
    expect(r).toMatchObject({ ok: false, status: 409, code: "RESET_REQUEST_ID_TAKEN" });
    expect(r.ok === false && r.body.nothingChanged).toBe(true);
    expect(await statusOf(dto.requestId)).toBe("DISCARDED");
    expect(await h.stockOfId(w.idOf(1))).toBe(100);
  });

  it("R4 a session left half-seeded by a crash is recovered by the retry: discarded, products released", async () => {
    const { w, dto } = await orphan("r4b", 3);
    // the crash shape: the seed stopped after some lines, so the seed was never marked complete
    await h.A.prisma.stockCountSession.update({
      where: { id: dto.requestId },
      data: { seedCompletedAt: null },
    });
    await h.A.prisma.stockCountLine.deleteMany({
      where: { sessionId: dto.requestId, productId: w.idOf(3) },
    });
    await age(w, dto.requestId, 11);
    const r = await settle(run(w, dto));
    console.log(
      `R4b observed: ${JSON.stringify(r.ok ? { ok: true } : { c: r.code, s: r.status })} status=${await statusOf(dto.requestId)}`,
    );
    expect(r).toMatchObject({ ok: false, status: 409, code: "RESET_REQUEST_ID_TAKEN" });
    expect(await statusOf(dto.requestId)).toBe("DISCARDED");
    expect(await h.A.prisma.stockCountLine.count({ where: { sessionId: dto.requestId } })).toBe(0);
    const again = await settle(run(w, await body(w)));
    expect(again.ok && again.v.applied).toBe(3); // nothing holds the products now
  });

  it("a refused apply changes nothing: a bad token or an empty scope leaves another stale reset untouched", async () => {
    const { w, dto: old } = await orphan("ref", 2);
    await age(w, old.requestId, 11);
    const chosen = await freeChosen(w, "reff");
    const badToken = await settle(run(w, await body(w, chosen, { previewToken: "x".repeat(64) })));
    expect(badToken).toMatchObject({ ok: false, status: 409, code: "RESET_SCOPE_CHANGED" });
    const op = admin(w, { role: "OPERATOR" });
    const denied = await settle(run(w, await body(w, ALL_PRODUCTS), op));
    expect(denied).toMatchObject({ ok: false, status: 403 });
    // the only product of this scope is held by the (not yet settled) orphan: nothing to change, still a refusal
    const heldOnly = {
      scope: {
        kind: "chosen",
        categories: [],
        includeUncategorized: false,
        productIds: [w.idOf(1)],
      },
      target: { qty: 0 },
      includeInactive: false,
    };
    const empty = await settle(run(w, await body(w, heldOnly)));
    console.log(
      `refused observed: ${badToken.ok ? "ok" : badToken.code}/${denied.ok ? "ok" : denied.status}/${empty.ok ? "ok" : empty.code} status=${await statusOf(old.requestId)}`,
    );
    expect(empty).toMatchObject({ ok: false, status: 400, code: "RESET_NOTHING_TO_CHANGE" });
    expect(await statusOf(old.requestId)).toBe("OPEN");
    expect(await movesOf(w, old.requestId)).toHaveLength(0);
  });
});
