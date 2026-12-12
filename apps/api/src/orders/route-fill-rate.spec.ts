import { FILL_RATE_WINDOW_DAYS as SHARED } from "@routeflow/types";
import { FILL_RATE_WINDOW_DAYS, readRouteFillRate } from "./route-fill-rate";

const line = (qty: number, deliveredQty: number, extra: Record<string, unknown> = {}) => ({
  qty,
  deliveredQty,
  boxes: null,
  pieces: null,
  unitsPerBox: null,
  unitLabel: null,
  product: { unitsPerBox: 12 },
  ...extra,
});

function fake(orders: unknown[], refused = 0) {
  const findMany = jest.fn().mockResolvedValue(orders);
  const count = jest.fn().mockResolvedValue(refused);
  return { db: { order: { findMany, count } } as never, findMany, count };
}
const NOW = new Date("2026-03-08T07:30:00Z");

describe("readRouteFillRate", () => {
  it("the local window equals the shared constant", () => {
    expect(FILL_RATE_WINDOW_DAYS).toBe(SHARED);
  });
  it("boxed line counts in pieces", async () => {
    const { db } = fake([{ lineItems: [line(2, 1), line(6, 6, { unitLabel: "Piece" })] }]);
    const r = await readRouteFillRate(db, null, NOW);
    expect(r.itemsPercent).toBe(60);
  });
  it("legacy delivered above qty is capped", async () => {
    const { db } = fake([{ lineItems: [line(10, 12, { unitLabel: "Piece" })] }]);
    expect((await readRouteFillRate(db, null, NOW)).itemsPercent).toBe(100);
  });
  it("refused orders sit beside the ratio", async () => {
    const { db } = fake([{ lineItems: [line(10, 10, { unitLabel: "Piece" })] }], 1);
    const r = await readRouteFillRate(db, null, NOW);
    expect(r).toMatchObject({ itemsPercent: 100, refused: 1, ordersCounted: 1, ordersInFull: 1 });
  });
  it("counts short orders", async () => {
    const { db } = fake([
      { lineItems: [line(10, 10, { unitLabel: "Piece" })] },
      { lineItems: [line(10, 5, { unitLabel: "Piece" })] },
    ]);
    const r = await readRouteFillRate(db, null, NOW);
    expect(r).toMatchObject({ ordersInFull: 1, ordersShort: 1, itemsPercent: 75 });
  });
  it("asks only for ROUTE, run, non-counter, DELIVERED orders and non-cancelled lines in the tenant's 30 days", async () => {
    const { db, findMany, count } = fake([]);
    await readRouteFillRate(db, "America/Los_Angeles", NOW);
    const arg = findMany.mock.calls[0][0];
    expect(arg.where).toMatchObject({
      routeRunId: { not: null },
      fulfillPath: "ROUTE",
      counterSale: false,
      status: "DELIVERED",
    });
    expect(arg.select.lineItems.where).toEqual({ status: { not: "CANCELLED" } });
    // tenant today is 2026-03-07; 30 days including today start 2026-02-06 (31 days back is out)
    const days = arg.where.routeRun.scheduledDate;
    expect(days.gte.toISOString()).toBe("2026-02-06T00:00:00.000Z");
    expect(days.lt.toISOString()).toBe("2026-03-08T00:00:00.000Z");
    expect(count.mock.calls[0][0].where).toMatchObject({ status: "REFUSED", counterSale: false });
  });
  it("nothing ordered returns null, not 0 or 100", async () => {
    const { db } = fake([]);
    expect(await readRouteFillRate(db, null, NOW)).toEqual({
      ordersInFull: 0,
      ordersCounted: 0,
      ordersShort: 0,
      refused: 0,
      itemsPercent: null,
    });
  });
});
