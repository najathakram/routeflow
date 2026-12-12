import { buildCountUnitWorld, CountUnitWorld, D, pid } from "./testing/count-unit-harness";

/**
 * Row 562 S2b (decision 2026-12-10, R5), unit level: where the commit's CAS runs.
 *  - A MARKED session (a reset): the CAS, the `stock-count.reset.committed` row and the skip rows run in ONE
 *    `tenantTransaction`, so a committed session without its row cannot exist. `AuditService.log` (which swallows
 *    errors) is not used. Never on the lost-CAS path.
 *  - An UNMARKED session (every ordinary count): today's bare CAS (`updateMany` outside any transaction) and the
 *    `audit.log` skip rows, unchanged (the guard).
 * The real-Postgres proof of "both or neither" is `stock-reset-commit.db.spec.ts`.
 */
const mockWithAdvisoryLock = jest.fn();
jest.mock("../common/db-locks", () => ({
  ...jest.requireActual("../common/db-locks"),
  withAdvisoryLock: (...args: unknown[]) => mockWithAdvisoryLock(...args),
}));

describe("commit CAS placement (562 S2b, R5)", () => {
  let w: CountUnitWorld;
  let txDepth: number;
  const at = { cas: -1, committedRow: -1, skipRow: -1 };
  const line = (i: number) => ({
    id: `line-${i}`,
    sessionId: "sess-1",
    productId: pid(i),
    mode: "REPLACE",
    countedQty: D(0),
    expectedQty: D(100),
    unitCostOverride: null,
  });
  const marker = {
    meta: { v: 1, after: { scope: { kind: "all" }, target: { qty: 0, unitLabel: null } } },
  };

  beforeEach(async () => {
    w = await buildCountUnitWorld(mockWithAdvisoryLock);
    w.seed([pid(1), pid(2)]);
    w.kinds.set(pid(2), "FAMILY");
    w.prisma.stockCountSession.findUnique.mockResolvedValue({
      id: "sess-1",
      status: "OPEN",
      movementReference: null,
      notes: null,
      startedAt: new Date("2026-10-01T00:00:00Z"),
      lines: [line(1), line(2)],
    });
    // one earlier run already applied p001, so "finish with skips" may skip the family p002
    w.ledger.push({ id: "mv-old", productId: pid(1), type: "ADJUSTMENT" });
    txDepth = 0;
    at.cas = at.committedRow = at.skipRow = -1;
    const run = w.prisma.tenantTransaction.getMockImplementation()!;
    w.prisma.tenantTransaction.mockImplementation(async (fn: any, opts?: any) => {
      txDepth++;
      try {
        return await run(fn, opts);
      } finally {
        txDepth--;
      }
    });
    w.prisma.stockCountSession.updateMany.mockImplementation(async () => {
      at.cas = txDepth;
      return { count: 1 };
    });
    (w.prisma.auditLog as any).create.mockImplementation(async ({ data }: any) => {
      if (data.action === "stock-count.reset.committed") at.committedRow = txDepth;
      if (data.action === "stock-count.line-skipped") at.skipRow = txDepth;
      return {};
    });
  });

  const user = { sub: "user-1" };

  it("a marked session: the CAS, the committed row and the skip row all run inside one transaction", async () => {
    (w.prisma.auditLog as any).findFirst.mockResolvedValue(marker);
    const res: any = await w.service.commitResetSession(
      "sess-1",
      { finishWithSkips: true } as any,
      user,
    );
    expect(res.skippedProducts).toHaveLength(1);
    expect(at).toEqual({ cas: 1, committedRow: 1, skipRow: 1 });
    expect(w.audit.log).not.toHaveBeenCalled();
  });

  it("a marked session whose CAS is lost writes no committed row and no skip row", async () => {
    (w.prisma.auditLog as any).findFirst.mockResolvedValue(marker);
    w.prisma.stockCountSession.updateMany.mockResolvedValue({ count: 0 });
    const open = await w.prisma.stockCountSession.findUnique({ where: { id: "sess-1" } });
    w.prisma.stockCountSession.findUnique
      .mockResolvedValueOnce(open)
      .mockResolvedValueOnce(open)
      .mockResolvedValueOnce(open)
      .mockResolvedValue({ status: "COMMITTED" });
    const res: any = await w.service.commitResetSession(
      "sess-1",
      { finishWithSkips: true } as any,
      user,
    );
    expect(res.alreadyCommitted).toBe(true);
    expect(w.prisma.auditLog.create).not.toHaveBeenCalled();
    expect(w.audit.log).not.toHaveBeenCalled();
  });

  it("guard: an unmarked count keeps the bare CAS (no transaction) and its audit.log skip rows", async () => {
    (w.prisma.auditLog as any).findFirst.mockResolvedValue(null);
    await w.service.commitStockCountSession("sess-1", { finishWithSkips: true } as any, user);
    expect(at.cas).toBe(0);
    expect(w.prisma.auditLog.create).not.toHaveBeenCalled();
    expect(w.audit.log).toHaveBeenCalledTimes(1);
    expect(w.audit.log.mock.calls[0][0]).toMatchObject({ action: "stock-count.line-skipped" });
  });

  it("commitResetSession refuses a session that is not a reset, and writes nothing", async () => {
    (w.prisma.auditLog as any).findFirst.mockResolvedValue(null);
    await expect(w.service.commitResetSession("sess-1", {} as any, user)).rejects.toMatchObject({
      status: 404,
    });
    expect(w.prisma.stockCountSession.updateMany).not.toHaveBeenCalled();
  });
});
