/**
 * Row 562 S2b (decision 2026-12-10, T6 and the finish door), real Postgres: a reset whose commit stopped part-way is
 * finished through `POST :id/finish`, which re-checks the caller against the STORED scope.
 *
 *  T6  a lock failure in commit batch 3 answers 503 with `committedLines: 100`; finish then gives one movement per product
 *      and one committed row, and no product moves twice.
 *  T6b an operator may not finish an All reset (403), an ordinary count and another business's id are 404.
 */
import { describeDb } from "../common/testing/db-spec";
import { useResetApplyHarness } from "./testing/stock-reset-db-helpers";

const SPEC = "stock-reset-finish.db.spec";

describeDb("Row 562 S2b - finishing a reset (real Postgres)", () => {
  const h = useResetApplyHarness(SPEC);
  const { admin, world, body, run, settle, movesOf, rowsOf, statusOf } = h;

  it("T6 batch 3 fails with 503 (100 lines saved); finish completes: one movement per product, one committed row", async () => {
    const w = await world("t6", 150);
    const dto = await body(w);
    const reference = `STOCK_COUNT-${dto.requestId}`;
    const original = h.A.prisma.tenantTransaction.bind(h.A.prisma) as any;
    let failing = true;
    jest.spyOn(h.A.prisma, "tenantTransaction").mockImplementation((async (fn: any, o?: any) => {
      if (failing) {
        const done = await h.A.prisma.stockMovement.count({
          where: { tenantId: w.tenantId, reference },
        });
        if (done >= 100 && done < 150)
          throw Object.assign(new Error("deadlock detected"), { code: "40P01" });
      }
      return original(fn, o);
    }) as any);
    const first = await settle(run(w, dto));
    failing = false;
    console.log(
      `T6 observed: first=${JSON.stringify(first.ok ? "ok" : { s: first.status, c: first.code, b: first.body?.committedLines })} saved=${(await movesOf(w, dto.requestId)).length}`,
    );
    expect(first).toMatchObject({ ok: false, status: 503, code: "LOCK_UNAVAILABLE" });
    expect(first.ok === false && first.body.committedLines).toBe(100);
    expect(await statusOf(dto.requestId)).toBe("OPEN");

    const done = await settle(h.inTenant(h.A, w, () => h.apply.finish(admin(w), dto.requestId)));
    expect(done.ok).toBe(true);
    expect(await movesOf(w, dto.requestId)).toHaveLength(150);
    expect(await statusOf(dto.requestId)).toBe("COMMITTED");
    expect(await rowsOf(w, "stock-count.reset.committed")).toHaveLength(1);
    expect(await h.stockOfId(w.idOf(150))).toBe(0);
  });

  it("T6b an operator may not finish an All reset; an ordinary count and a stranger's id are 404", async () => {
    const w = await world("t6b", 2);
    const dto = await body(w);
    const crash = jest
      .spyOn(h.A.inventory, "commitResetSession")
      .mockRejectedValueOnce(new Error("process died"));
    await settle(run(w, dto));
    crash.mockRestore();
    const fin = (id: string, user: any, world = w) =>
      settle(h.inTenant(h.A, world, () => h.apply.finish(user, id)));
    const op = await fin(dto.requestId, admin(w, { role: "OPERATOR" }));
    console.log(`T6b observed: operator=${JSON.stringify(op.ok ? "ok" : op.code)}`);
    expect(op).toMatchObject({ ok: false, status: 403, code: "RESET_ALL_ADMIN_ONLY" });
    expect(await statusOf(dto.requestId)).toBe("OPEN");
    const ordinary = await h.seedCountWorld("t6b-o", 1);
    expect(await fin(ordinary.sessionId, admin(ordinary), ordinary)).toMatchObject({
      ok: false,
      status: 404,
    });
    expect(await fin(dto.requestId, admin(ordinary), ordinary)).toMatchObject({
      ok: false,
      status: 404,
    });
  });
});
