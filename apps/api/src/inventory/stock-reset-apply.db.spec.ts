/**
 * Row 562 S2b (decision 2026-12-10, R6 / T3 T9 T10 T12 T19), real Postgres, throwaway `qa-*` tenants: the APPLY of a
 * stock reset through the count engine. `requestId` is the session id; the session is marked by the audit row
 * `stock-count.reset.started`; the commit is the engine's batched, locked commit.
 */
import type { TobaccoReportRow } from "../tobacco/tobacco-report.types";
import { TobaccoReportService } from "../tobacco/tobacco-report.service";
import { describeDb } from "../common/testing/db-spec";
import { type CountWorld } from "./testing/count-db-harness";
import { ALL_PRODUCTS, useResetApplyHarness } from "./testing/stock-reset-db-helpers";

const SPEC = "stock-reset-apply.db.spec";

describeDb("Row 562 S2b - the stock reset apply (real Postgres)", () => {
  const h = useResetApplyHarness(SPEC);
  const { admin, world, body, run, settle, sessions, movesOf, rowsOf, beforeCommit } = h;
  const all = ALL_PRODUCTS;

  it("T3 a fresh apply commits and a sale after the seed is kept (50, sale of 5, reset to 0 = -5)", async () => {
    const w = await world("t3", 1, 50);
    beforeCommit(() => h.sell(w.idOf(1), 5));
    const dto = await body(w);
    const r = await settle(run(w, dto));
    const s = await h.A.prisma.stockCountSession.findUniqueOrThrow({
      where: { id: dto.requestId },
    });
    const moves = await movesOf(w, dto.requestId);
    console.log(
      `T3 observed: ${JSON.stringify(r.ok ? { ok: true, applied: r.v.applied } : r)} status=${s.status} stock=${await h.stockOfId(w.idOf(1))} adj=${moves.map((m) => `${m.type}${m.quantity}`)}`,
    );
    expect(r.ok && r.v.applied).toBe(1);
    expect(s.status).toBe("COMMITTED");
    expect(await h.stockOfId(w.idOf(1))).toBe(-5);
    expect(moves.map((m) => `${m.type}${m.quantity}`)).toEqual(["ADJUSTMENT-50"]);
    expect(await rowsOf(w, "stock-count.reset.started")).toHaveLength(1);
    expect(await rowsOf(w, "stock-count.reset.committed")).toHaveLength(1);
  });

  it("T19 a product deleted after the seed: the rest commits, the answer says N of M", async () => {
    const w = await world("t19", 3);
    beforeCommit(() => h.A.prisma.product.delete({ where: { id: w.idOf(2) } }));
    const dto = await body(w);
    const r = await settle(run(w, dto));
    const s = await h.A.prisma.stockCountSession.findUniqueOrThrow({
      where: { id: dto.requestId },
    });
    const moves = await movesOf(w, dto.requestId);
    console.log(
      `T19 observed: ${JSON.stringify(r.ok ? { ok: true, applied: r.v.applied, previewed: r.v.previewedCount } : r)} status=${s.status} moves=${moves.length}`,
    );
    expect(r.ok && r.v).toMatchObject({ applied: 2, previewedCount: 3 });
    expect(s.status).toBe("COMMITTED");
    expect(moves).toHaveLength(2);
  });

  it("T19b a product deactivated after the seed is skipped as PRODUCT_INACTIVE and listed", async () => {
    const w = await world("t19b", 3);
    beforeCommit(() =>
      h.A.prisma.product.update({ where: { id: w.idOf(2) }, data: { isActive: false } }),
    );
    const dto = await body(w);
    const r = await settle(run(w, dto));
    console.log(
      `T19b observed: ${JSON.stringify(r.ok ? { ok: true, applied: r.v.applied, skipped: r.v.skippedProducts } : r)} stock2=${await h.stockOfId(w.idOf(2))}`,
    );
    expect(r.ok && r.v.applied).toBe(2);
    expect(r.ok && r.v.skippedProducts).toEqual([
      expect.objectContaining({ productId: w.idOf(2), reason: "PRODUCT_INACTIVE" }),
    ]);
    expect(await h.stockOfId(w.idOf(2))).toBe(100);
    expect(await h.stockOfId(w.idOf(1))).toBe(0);
  });

  it("T9 a product that joins the scope after the preview: 409 RESET_SCOPE_CHANGED, nothing written", async () => {
    const w = await world("t9", 2);
    const dto = await body(w);
    await h.A.prisma.product.create({
      data: {
        id: `${w.tenantId.slice(0, 8)}-t9-late`,
        name: "Late arrival",
        unit: "ea",
        pricePerUnit: 10,
        currentStock: 7,
        tenantId: w.tenantId,
      },
    });
    const before = await sessions(w);
    const r = await settle(run(w, dto));
    console.log(`T9 observed: ${JSON.stringify(r)} sessions ${before} -> ${await sessions(w)}`);
    expect(r).toMatchObject({ ok: false, status: 409, code: "RESET_SCOPE_CHANGED" });
    expect(await sessions(w)).toBe(before);
    expect(await movesOf(w, dto.requestId)).toHaveLength(0);
  });

  it("T10 a product in another open count is left out and the answer names that count", async () => {
    const w = await world("t10", 3);
    const other = await h.addSession(w, "Aisle 4 count");
    await h.addLegacyLine(other, w.idOf(1));
    const dto = await body(w);
    const r = await settle(run(w, dto));
    console.log(`T10 observed: ${JSON.stringify(r.ok ? r.v.openCounts : r)}`);
    expect(r.ok && r.v.applied).toBe(2);
    expect(r.ok && r.v.openCounts).toEqual([
      expect.objectContaining({ sessionId: other.sessionId, sessionName: "Aisle 4 count" }),
    ]);
    expect(await h.stockOfId(w.idOf(1))).toBe(100);
  });

  it("T12 roles: operator All 403, operator chosen 200, driver and read-only customer 403, impersonated admin 200 with impersonatedBy on both rows", async () => {
    const w = await world("t12", 2);
    const chosen = {
      scope: {
        kind: "chosen",
        categories: [],
        includeUncategorized: false,
        productIds: [w.idOf(1)],
      },
      target: { qty: 0 },
      includeInactive: false,
    };
    const op = admin(w, { role: "OPERATOR" });
    const driver = admin(w, { role: "DRIVER" });
    const forbid = (user: any, base: any) => body(w, base).then((dto) => settle(run(w, dto, user)));
    const before = await sessions(w);
    expect(await forbid(op, all)).toMatchObject({
      ok: false,
      status: 403,
      code: "RESET_ALL_ADMIN_ONLY",
    });
    // a driver and the portal (read-only) customer role may not reset even a chosen list
    expect(await forbid(driver, chosen)).toMatchObject({ ok: false, status: 403 });
    expect(await forbid(admin(w, { role: "CUSTOMER" }), chosen)).toMatchObject({
      ok: false,
      status: 403,
    });
    expect(await sessions(w)).toBe(before);
    expect((await forbid(op, chosen)).ok).toBe(true);
    const support = admin(w, { impersonatedBy: w.userId });
    const dto = await body(w, all);
    expect((await settle(run(w, dto, support))).ok).toBe(true);
    const started = await rowsOf(w, "stock-count.reset.started");
    const committed = await rowsOf(w, "stock-count.reset.committed");
    const mine = (rows: typeof started) => rows.filter((r) => r.entityId === dto.requestId);
    expect(mine(started)[0]?.impersonatedBy).toBe(w.userId);
    expect(mine(committed)[0]?.impersonatedBy).toBe(w.userId);
  });

  it("T4 a tobacco reset in October leaves September's ending stock (the regulated figure) unchanged", async () => {
    const w = await world("t4", 1, 40);
    const productId = w.idOf(1);
    await h.A.prisma.product.update({ where: { id: productId }, data: { isTobacco: true } });
    const year = new Date().getUTCFullYear() - 1;
    const september = new Date(Date.UTC(year, 8, 30, 12));
    await h.A.prisma.stockMovement.create({
      data: {
        tenantId: w.tenantId,
        productId,
        type: "ADJUSTMENT",
        quantity: 40,
        stockAfter: 40,
        reference: "SEPT-CLOSE",
        effectiveAt: september,
        performedById: w.userId,
      },
    });
    // the tobacco report's own calculation: ending stock = currentStock - sum(movements dated after the period)
    const report = new TobaccoReportService(h.A.prisma, {} as never, {} as never, {} as never);
    // buildRows is private; this is the one place a spec reads it, typed to its real result
    const buildRows = (
      report as unknown as {
        buildRows(start: Date, end: Date): Promise<{ rows: TobaccoReportRow[] }>;
      }
    ).buildRows.bind(report);
    const septEnding = async () => {
      let rows: TobaccoReportRow[] = [];
      await h.inTenant(h.A, w, async () => {
        const built = await buildRows(
          new Date(Date.UTC(year, 8, 1)),
          new Date(Date.UTC(year, 8, 30, 23, 59, 59, 999)),
        );
        rows = built.rows;
      });
      return rows.find((r) => r.productId === productId)?.endingStockQty;
    };
    const before = await septEnding();
    const dto = await body(w);
    const r = await settle(run(w, dto));
    const [reset] = await movesOf(w, dto.requestId);
    const after = await septEnding();
    console.log(
      `T4 observed: ok=${r.ok} septEndingBefore=${before} septEndingAfter=${after} resetAt=${reset?.effectiveAt.toISOString()}`,
    );
    expect(r.ok).toBe(true);
    expect(before).toBe("40");
    expect(after).toBe("40");
    expect(reset.effectiveAt.toISOString().slice(0, 10)).toBe(
      new Date().toISOString().slice(0, 10),
    );
  });
});
