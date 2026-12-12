import { readDueToday } from "./due-today";

const NOW = new Date("2026-03-08T07:30:00Z");
const fake = (rows: unknown[]) => {
  const findMany = jest.fn().mockResolvedValue(rows);
  return { db: { order: { findMany } } as never, findMany };
};

describe("readDueToday", () => {
  it("LA tenant at 23:30 local asks for the tenant's day, not the UTC day", async () => {
    const { db, findMany } = fake([]);
    await readDueToday(db, "America/Los_Angeles", NOW);
    const { gte, lt } = findMany.mock.calls[0][0].where.OR[0].routeRun.scheduledDate;
    expect([gte.toISOString(), lt.toISOString()]).toEqual([
      "2026-03-07T00:00:00.000Z",
      "2026-03-08T00:00:00.000Z",
    ]);
  });
  it("run day wins: requested day only counts for an order with no run", async () => {
    const { db, findMany } = fake([]);
    await readDueToday(db, null, NOW);
    const w = findMany.mock.calls[0][0].where;
    expect(w.OR[0]).toHaveProperty("routeRun");
    expect(w.OR[1]).toMatchObject({ routeRunId: null });
    expect(w.OR[1].requestedDeliveryDate).toEqual(w.OR[0].routeRun.scheduledDate);
  });
  it("leaves out draft, cancelled, counter and pickup", async () => {
    const { db, findMany } = fake([]);
    await readDueToday(db, null, NOW);
    expect(findMany.mock.calls[0][0].where).toMatchObject({
      counterSale: false,
      fulfillPath: { in: ["ROUTE", "SHIP"] },
      status: { notIn: ["DRAFT", "CANCELLED"] },
    });
  });
  it("done, refused and to go", async () => {
    const { db } = fake([
      { status: "DELIVERED", fulfillPath: "ROUTE", shippedAt: null },
      { status: "CONFIRMED", fulfillPath: "SHIP", shippedAt: new Date() },
      { status: "REFUSED", fulfillPath: "ROUTE", shippedAt: null },
      { status: "CONFIRMED", fulfillPath: "ROUTE", shippedAt: null },
    ]);
    expect(await readDueToday(db, null, NOW)).toEqual({ due: 4, done: 2, refused: 1, toGo: 1 });
  });
  it("nothing due is all zeros", async () => {
    expect(await readDueToday(fake([]).db, null, NOW)).toEqual({
      due: 0,
      done: 0,
      refused: 0,
      toGo: 0,
    });
  });
});
