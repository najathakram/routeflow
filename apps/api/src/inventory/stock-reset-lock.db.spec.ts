/**
 * Row 562 S2b (decision 2026-12-10, C1 / R2), real Postgres: a count session MARKED as a stock reset is locked.
 * The marker is the AuditLog row `stock-count.reset.started` for the session id; the five doors of the count engine
 * (amend, line edit, line remove, discard, routed commit) each answer 409 RESET_COUNT_LOCKED, and nothing is written.
 * A session with no marker (every ordinary count) behaves as it always did.
 *
 *  L1  amend of a reset session: 409, no new session.
 *  L2  discard of a reset session (untouched, and half-committed): 409, status stays OPEN.
 *  L3  line edit and line remove: 409, the lines are unchanged.
 *  L4  routed commit: 409, 0 movements.
 *  L5  an unmarked session (guard): the same five doors still work.
 */
import { describeDb } from "../common/testing/db-spec";
import { useCountDbHarness, type CountWorld } from "./testing/count-db-harness";

const SPEC = "stock-reset-lock.db.spec";
const STARTED = "stock-count.reset.started";

describeDb("Row 562 S2b - a reset count is locked (real Postgres)", () => {
  const h = useCountDbHarness(SPEC);

  /** The marker, planted straight into the table (the apply writes it with the session create, commit 3). */
  const plantMarker = (w: CountWorld) =>
    h.A.prisma.auditLog.create({
      data: {
        tenantId: w.tenantId,
        userId: w.userId,
        action: STARTED,
        entityType: "stock-count",
        entityId: w.sessionId,
        meta: {
          v: 1,
          via: "STAFF",
          before: null,
          after: {
            scope: { kind: "all" },
            target: { qty: 0, unitLabel: null },
            includeInactive: false,
          },
          reason: "planted",
          refs: [],
        },
      },
    });
  const outcome = (p: Promise<unknown>) =>
    p.then(
      (v) => ({ ok: true as const, v: v as any }),
      (e: any) => ({
        ok: false as const,
        status: e?.getStatus?.() as number | undefined,
        code: e?.getResponse?.()?.code as string | undefined,
      }),
    );
  const sessionCount = (w: CountWorld) =>
    h.A.prisma.stockCountSession.count({ where: { tenantId: w.tenantId } });

  it("L1 amend of a reset session is 409 RESET_COUNT_LOCKED and creates no session", async () => {
    const w = await h.seedCountWorld("l1", 2);
    await h.commitSession(h.A, w);
    await plantMarker(w);
    const before = await sessionCount(w);
    const r = await outcome(
      h.inTenant(h.A, w, () =>
        h.A.inventory.startStockCountSession({ amendsSessionId: w.sessionId } as any, {
          sub: w.userId,
        }),
      ),
    );
    console.log(`L1 observed: ${JSON.stringify(r)} sessions ${before} -> ${await sessionCount(w)}`);
    expect(r).toEqual({ ok: false, status: 409, code: "RESET_COUNT_LOCKED" });
    expect(await sessionCount(w)).toBe(before);
  });

  it("L2 discard of an untouched reset session is 409 and the session stays OPEN", async () => {
    const w = await h.seedCountWorld("l2", 2);
    await plantMarker(w);
    const r = await outcome(
      h.inTenant(h.A, w, () => h.A.inventory.discardStockCountSession(w.sessionId)),
    );
    console.log(`L2 observed: ${JSON.stringify(r.ok ? { ok: true, status: r.v.status } : r)}`);
    expect(r).toEqual({ ok: false, status: 409, code: "RESET_COUNT_LOCKED" });
    expect((await h.sessionOf(w)).status).toBe("OPEN");
  });

  it("L2b discard of a half-committed reset session is 409 RESET_COUNT_LOCKED, status OPEN", async () => {
    const w = await h.seedCountWorld("l2b", 3);
    await plantMarker(w);
    // batch 1 landed for the first product in an earlier, interrupted run
    await h.A.prisma.product.update({ where: { id: w.idOf(1) }, data: { currentStock: 90 } });
    await h.A.prisma.stockMovement.create({
      data: {
        tenantId: w.tenantId,
        productId: w.idOf(1),
        type: "ADJUSTMENT",
        quantity: -10,
        stockAfter: 90,
        reference: `STOCK_COUNT-${w.sessionId}`,
        performedById: w.userId,
      },
    });
    const r = await outcome(
      h.inTenant(h.A, w, () => h.A.inventory.discardStockCountSession(w.sessionId)),
    );
    console.log(`L2b observed: ${JSON.stringify(r)}`);
    expect(r).toEqual({ ok: false, status: 409, code: "RESET_COUNT_LOCKED" });
    expect((await h.sessionOf(w)).status).toBe("OPEN");
  });

  it("L3 line edit and line remove on a reset session are 409 and the lines are unchanged", async () => {
    const w = await h.seedCountWorld("l3", 2);
    await plantMarker(w);
    const lines = () =>
      h.A.prisma.stockCountLine.findMany({
        where: { sessionId: w.sessionId },
        orderBy: { productId: "asc" },
        select: { productId: true, countedQty: true },
      });
    const before = JSON.stringify(await lines());
    const edit = await outcome(
      h.upsert(h.A, w, { productId: w.idOf(1), countedQty: 5, mode: "REPLACE" }),
    );
    const remove = await outcome(
      h.inTenant(h.A, w, () => h.A.inventory.removeStockCountLine(w.sessionId, w.idOf(2))),
    );
    console.log(
      `L3 observed: edit=${JSON.stringify(edit.ok ? "ok" : edit)} remove=${JSON.stringify(remove.ok ? "ok" : remove)}`,
    );
    expect(edit).toEqual({ ok: false, status: 409, code: "RESET_COUNT_LOCKED" });
    expect(remove).toEqual({ ok: false, status: 409, code: "RESET_COUNT_LOCKED" });
    expect(JSON.stringify(await lines())).toBe(before);
  });

  it("L4 the routed commit of a reset session is 409 and writes no movement", async () => {
    const w = await h.seedCountWorld("l4", 2);
    await plantMarker(w);
    const r = await outcome(h.commitSession(h.A, w));
    console.log(
      `L4 observed: ${JSON.stringify(r.ok ? { ok: true, applied: r.v.applied } : r)} movements=${(await h.countMovements(w)).length}`,
    );
    expect(r).toEqual({ ok: false, status: 409, code: "RESET_COUNT_LOCKED" });
    expect(await h.countMovements(w)).toHaveLength(0);
    expect(await h.stockOfId(w.idOf(1))).toBe(100);
  });

  it("L5 (guard) an unmarked session keeps every door: edit, remove, discard, commit, amend", async () => {
    const w = await h.seedCountWorld("l5", 3);
    expect(
      (await outcome(h.upsert(h.A, w, { productId: w.idOf(1), countedQty: 80, mode: "REPLACE" })))
        .ok,
    ).toBe(true);
    expect(
      (
        await outcome(
          h.inTenant(h.A, w, () => h.A.inventory.removeStockCountLine(w.sessionId, w.idOf(3))),
        )
      ).ok,
    ).toBe(true);
    expect((await outcome(h.commitSession(h.A, w))).ok).toBe(true);
    const amend = await outcome(
      h.inTenant(h.A, w, () =>
        h.A.inventory.startStockCountSession({ amendsSessionId: w.sessionId } as any, {
          sub: w.userId,
        }),
      ),
    );
    expect(amend.ok).toBe(true);
    const discard = await outcome(
      h.inTenant(h.A, w, () => h.A.inventory.discardStockCountSession((amend as any).v.id)),
    );
    expect(discard.ok).toBe(true);
  });
});
