import { followUpWorklist } from "./follow-up-worklist";

/** W-1490 PR-A1: the reader's mapping, paging and policy batch, on a recording fake of the SQL client. */
const NOW = new Date("2026-12-05T15:00:00.000Z");
const raw = (over: Record<string, unknown> = {}) => ({
  id: "i1",
  invoiceNumber: "INV-1",
  customerId: "c1",
  customerName: "Acme Market",
  dueDate: new Date("2026-11-25T00:00:00.000Z"),
  balance: "60.00",
  ...over,
});
const harness = (rows: unknown[], batch: unknown = 10) => {
  const $queryRaw = jest.fn().mockResolvedValue(rows);
  const resolve = jest.fn().mockResolvedValue(batch);
  return {
    $queryRaw,
    resolve,
    deps: { db: { $queryRaw, $executeRaw: jest.fn() }, policies: { resolve } },
  };
};
const bound = (q: unknown) => (q as { values: unknown[] }).values;

describe("followUpWorklist", () => {
  it("maps rows: confirmed balance rounded to cents, overdue days from the tenant day on the server", async () => {
    const h = harness([raw({ balance: "60.005" }), raw({ id: "i2", balance: "10" })]);
    const page = await followUpWorklist(h.deps, "t1", { now: NOW });
    expect(page.rows[0]).toMatchObject({
      invoiceId: "i1",
      customerName: "Acme Market",
      dueDate: "2026-11-25",
      balanceDue: 60.01,
      daysOverdue: 10,
    });
    expect(page.rows[1].balanceDue).toBe(10);
  });

  it("resolves the daily batch from invoicing.followUpDailyBatch and reads one extra row to know there is more", async () => {
    const h = harness([raw(), raw({ id: "i2" }), raw({ id: "i3" })], 5);
    const page = await followUpWorklist(h.deps, "t1", { now: NOW, limit: 2 });
    expect(h.resolve).toHaveBeenCalledWith("t1", "invoicing.followUpDailyBatch");
    expect(page.batch).toBe(5);
    expect(page.rows).toHaveLength(2);
    expect(page.hasMore).toBe(true);
    expect(bound(h.$queryRaw.mock.calls[0][0])).toEqual(expect.arrayContaining([3, 0])); // LIMIT 2 + 1, OFFSET 0
  });

  it("a page defaults to the batch, and an unknown policy value falls back to 10", async () => {
    const h = harness([], 7);
    const page = await followUpWorklist(h.deps, "t1", { now: NOW });
    expect(page.batch).toBe(10);
    expect(bound(h.$queryRaw.mock.calls[0][0])).toContain(11);
  });

  it("refuses an unscoped read and caps a page at the largest batch", async () => {
    await expect(followUpWorklist(harness([]).deps, "")).rejects.toThrow(/tenant/);
    const h = harness([]);
    await followUpWorklist(h.deps, "t1", { now: NOW, limit: 5000 });
    expect(bound(h.$queryRaw.mock.calls[0][0])).toContain(51);
  });

  it("is read only: it never calls the write client", async () => {
    const h = harness([raw()]);
    await followUpWorklist(h.deps, "t1", { now: NOW });
    expect(h.deps.db.$executeRaw).not.toHaveBeenCalled();
  });
});
