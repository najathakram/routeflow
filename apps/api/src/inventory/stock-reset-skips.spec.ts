import { buildCountUnitWorld, CountUnitWorld, D, pid } from "./testing/count-unit-harness";

/**
 * Row 562 S2b (decision 2026-12-10, R6 and chair note N3b), unit level: a MARKED reset commits what it can and lists
 * what it cannot, on the FIRST run (no `finishWithSkips`, no "partly saved" rule).
 *  - a product deleted between the pre-read and the batch lock (the in-batch race) is skipped as PRODUCT_DELETED;
 *  - a product that is a FAMILY now is skipped as PRODUCT_IS_FAMILY (a plain count would answer 400);
 *  - a product deactivated since the seed is skipped as PRODUCT_INACTIVE only when the reset left inactive ones out;
 *  - the same products in an ORDINARY count are unchanged: the 400 for a family, no skip for an inactive product.
 */
const mockWithAdvisoryLock = jest.fn();
jest.mock("../common/db-locks", () => ({
  ...jest.requireActual("../common/db-locks"),
  withAdvisoryLock: (...args: unknown[]) => mockWithAdvisoryLock(...args),
}));

describe("a marked reset skips what it cannot change (562 S2b, R6)", () => {
  let w: CountUnitWorld;
  const line = (i: number) => ({
    id: `line-${i}`,
    sessionId: "sess-1",
    productId: pid(i),
    mode: "REPLACE",
    countedQty: D(0),
    expectedQty: D(100),
    unitCostOverride: null,
  });
  const user = { sub: "user-1" };
  const marked = (includeInactive: boolean) => ({
    meta: {
      v: 1,
      after: { scope: { kind: "all" }, target: { qty: 0, unitLabel: null }, includeInactive },
    },
  });

  beforeEach(async () => {
    w = await buildCountUnitWorld(mockWithAdvisoryLock);
    w.seed([pid(1), pid(2), pid(3)]);
    w.prisma.stockCountSession.findUnique.mockResolvedValue({
      id: "sess-1",
      status: "OPEN",
      movementReference: null,
      notes: null,
      startedAt: new Date("2026-10-01T00:00:00Z"),
      lines: [line(1), line(2), line(3)],
    });
  });

  it("N3b a product that vanishes after the pre-read is skipped as PRODUCT_DELETED and the rest commits", async () => {
    (w.prisma.auditLog as any).findFirst.mockResolvedValue(marked(false));
    const read = w.prisma.product.findMany.getMockImplementation()!;
    let first = true;
    w.prisma.product.findMany.mockImplementation(async (args: any) => {
      const rows = await read(args);
      if (first) {
        first = false;
        w.gone.add(pid(2)); // deleted after the pre-read, before the batch lock
      }
      return rows;
    });
    const res: any = await w.service.commitResetSession("sess-1", {} as any, user);
    expect(res.applied).toBe(2);
    expect(res.skippedProducts).toEqual([{ productId: pid(2), reason: "PRODUCT_DELETED" }]);
    expect(w.stock.get(pid(1))!.toNumber()).toBe(0);
    expect(w.stock.get(pid(3))!.toNumber()).toBe(0);
  });

  it("a FAMILY now is skipped on the first run (no 400), and the rest commits", async () => {
    (w.prisma.auditLog as any).findFirst.mockResolvedValue(marked(false));
    w.kinds.set(pid(3), "FAMILY");
    const res: any = await w.service.commitResetSession("sess-1", {} as any, user);
    expect(res.applied).toBe(2);
    expect(res.skippedProducts).toEqual([
      { productId: pid(3), name: `Widget ${pid(3)}`, reason: "PRODUCT_IS_FAMILY" },
    ]);
  });

  it("an inactive product is skipped when the reset left inactive ones out, counted when it included them", async () => {
    w.active.set(pid(2), false);
    (w.prisma.auditLog as any).findFirst.mockResolvedValue(marked(false));
    const out: any = await w.service.commitResetSession("sess-1", {} as any, user);
    expect(out.applied).toBe(2);
    expect(out.skippedProducts).toEqual([
      { productId: pid(2), name: `Widget ${pid(2)}`, reason: "PRODUCT_INACTIVE" },
    ]);

    w.seed([pid(1), pid(2), pid(3)]);
    (w.prisma.auditLog as any).findFirst.mockResolvedValue(marked(true));
    const inc: any = await w.service.commitResetSession("sess-1", {} as any, user);
    expect(inc.applied).toBe(3);
    expect(inc.skippedProducts).toEqual([]);
  });

  it("guard: an ordinary count still answers 400 for a FAMILY and counts an inactive product", async () => {
    (w.prisma.auditLog as any).findFirst.mockResolvedValue(null);
    w.kinds.set(pid(3), "FAMILY");
    await expect(
      w.service.commitStockCountSession("sess-1", {} as any, user),
    ).rejects.toMatchObject({ status: 400 });
    w.kinds.delete(pid(3));
    w.active.set(pid(2), false);
    const res: any = await w.service.commitStockCountSession("sess-1", {} as any, user);
    expect(res.applied).toBe(3);
    expect(res.skippedProducts ?? []).toEqual([]);
  });
});
