/**
 * Row 562 S2b (decision 2026-12-10, R5 / T18), real Postgres: a MARKED session's commit writes the CAS and the
 * `stock-count.reset.committed` row in one transaction. Reached through the unrouted `commitResetSession` (the routed
 * commit refuses a marked session).
 *
 *  C1  a reset commit: movements per line, COMMITTED, exactly one committed row, values from the movements.
 *  C2  T18 a throw after the CAS: both or neither. The session stays OPEN with no committed row; the retry finishes
 *      it with one row and no second movement.
 */
import * as markerModule from "./stock-reset-marker";
import { describeDb } from "../common/testing/db-spec";
import { useCountDbHarness, type CountWorld } from "./testing/count-db-harness";

const SPEC = "stock-reset-commit.db.spec";

describeDb("Row 562 S2b - the reset commit's CAS and committed row (real Postgres)", () => {
  const h = useCountDbHarness(SPEC);

  const plantMarker = (w: CountWorld) =>
    h.A.prisma.auditLog.create({
      data: {
        tenantId: w.tenantId,
        userId: w.userId,
        action: "stock-count.reset.started",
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
  const commit = (w: CountWorld) =>
    h.inTenant(h.A, w, () =>
      h.A.inventory.commitResetSession(w.sessionId, {} as any, { sub: w.userId }),
    );
  const committedRows = (w: CountWorld) =>
    h.A.prisma.auditLog.findMany({
      where: {
        tenantId: w.tenantId,
        entityId: w.sessionId,
        action: "stock-count.reset.committed",
      },
    });

  it("C1 a reset commit moves each line, flips COMMITTED and writes one committed row from the movements", async () => {
    const w = await h.seedCountWorld("c1", 2, { counted: () => 0 });
    await plantMarker(w);
    const r: any = await commit(w);
    const rows = await committedRows(w);
    console.log(
      `C1 observed: applied=${r.applied} status=${(await h.sessionOf(w)).status} rows=${rows.length} after=${JSON.stringify((rows[0]?.meta as any)?.after)}`,
    );
    expect(r.applied).toBe(2);
    expect((await h.sessionOf(w)).status).toBe("COMMITTED");
    expect(await h.stockOfId(w.idOf(1))).toBe(0);
    expect(rows).toHaveLength(1);
    const after = (rows[0].meta as any).after;
    expect(after).toMatchObject({ changed: 2, unitsAdded: 0, unitsRemoved: 200 });
    // 100 pieces at an average cost of 2 each, two products: 400 before, 0 after
    expect((rows[0].meta as any).before).toMatchObject({ valueBefore: 400 });
    expect(after).toMatchObject({ valueAfter: 0 });
  });

  it("C2 T18 a throw after the CAS rolls the CAS back, and the retry writes one row and no new movement", async () => {
    const w = await h.seedCountWorld("c2", 2, { counted: () => 0 });
    await plantMarker(w);
    jest.spyOn(markerModule, "writeResetCommitted").mockRejectedValueOnce(new Error("forced"));
    const failed = await commit(w).then(
      () => "ok",
      (e: any) => e?.message,
    );
    const status = (await h.sessionOf(w)).status;
    const rows = (await committedRows(w)).length;
    const movements = (await h.countMovements(w)).length;
    console.log(
      `C2 observed: first=${failed} status=${status} rows=${rows} movements=${movements}`,
    );
    expect(failed).toBe("forced");
    expect(status).toBe("OPEN");
    expect(rows).toBe(0);
    expect(movements).toBe(2);

    const retry: any = await commit(w);
    expect(retry.alreadyCommitted).not.toBe(true);
    expect((await h.sessionOf(w)).status).toBe("COMMITTED");
    expect(await committedRows(w)).toHaveLength(1);
    expect(await h.countMovements(w)).toHaveLength(2);
  });
});
