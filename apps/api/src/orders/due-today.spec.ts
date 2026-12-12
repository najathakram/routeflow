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
  const row = (status: string, shippedAt: Date | null = null, fulfillPath = "SHIP") => ({
    status,
    fulfillPath,
    shippedAt,
  });
  it("done, refused and to go", async () => {
    const { db } = fake([
      row("DELIVERED", null, "ROUTE"),
      row("OUT_FOR_DELIVERY", new Date()),
      row("REFUSED", null, "ROUTE"),
      row("CONFIRMED", null, "ROUTE"),
    ]);
    expect(await readDueToday(db, null, NOW)).toEqual({ due: 4, done: 2, refused: 1, toGo: 1 });
  });
  it("a SHIP order unmarked shipped (CONFIRMED, shippedAt kept) is still to go", async () => {
    const { db } = fake([row("CONFIRMED", new Date()), row("CONFIRMED", null, "ROUTE")]);
    expect(await readDueToday(db, null, NOW)).toEqual({ due: 2, done: 0, refused: 0, toGo: 2 });
  });
  it("a REFUSED SHIP order with shippedAt counts as refused only", async () => {
    const { db } = fake([row("REFUSED", new Date())]);
    expect(await readDueToday(db, null, NOW)).toEqual({ due: 1, done: 0, refused: 1, toGo: 0 });
  });
  it("an OUT_FOR_DELIVERY SHIP order with the carrier is done", async () => {
    const { db } = fake([row("OUT_FOR_DELIVERY", new Date())]);
    expect(await readDueToday(db, null, NOW)).toEqual({ due: 1, done: 1, refused: 0, toGo: 0 });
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
