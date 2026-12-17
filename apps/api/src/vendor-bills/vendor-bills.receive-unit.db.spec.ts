/**
 * W-2213 P2 against real Postgres: a bill line in the supplier's unit converts ONCE at receive
 * (lineInventoryDelta is the only converter). Product A: 5 a box, average cost 9.0000, stock 20.
 * Collected only by `jest.db.config.js`; run with `npm run local:test:db`.
 */
import { describeDb } from "../common/testing/db-spec";
import { setupBillUnitRig, type CreateWidget } from "./testing/bill-unit-db-rig";

// Product A: 5 a box, 20 pieces at 9.0000.
const WIDGET: CreateWidget = (prisma, name, tenantId) =>
  prisma.product.create({
    data: {
      name,
      tenantId,
      unit: "ea",
      unitsPerBox: 5,
      pricePerUnit: 10,
      currentStock: 20,
      averageCost: 9,
      costingMethod: "AVCO",
    },
  });

describeDb("W-2213 bill receive converts once — real Postgres", () => {
  let rig: Awaited<ReturnType<typeof setupBillUnitRig>>;
  beforeAll(async () => {
    rig = await setupBillUnitRig(WIDGET);
  });
  afterAll(() => rig.cleanup());

  it("a box line received converts once", async () => {
    const w = await rig.seedWorld("box");
    const bill = await rig.createBill(w, [rig.line(w, { packSize: 5 })]);
    await rig.receive(w, bill.id);
    // +50 pieces at 10.0000: (20 x 9 + 50 x 10) / 70.
    expect(await rig.product(w)).toEqual({ stock: 70, avg: 9.7143 });
    expect(Number(bill.totalOwed)).toBe(500);
  });

  it("a piece line is stated and books its pieces at its price", async () => {
    const w = await rig.seedWorld("piece");
    const bill = await rig.createBill(w, [rig.line(w, { unitCost: 10, unitLabel: "Piece" })]);
    await rig.receive(w, bill.id);
    expect(await rig.product(w)).toEqual({ stock: 30, avg: 9.3333 });
    expect(Number(bill.totalOwed)).toBe(100);
  });

  it("an unstated line books boxes as pieces (today's wrong value; B743 is dark until P6)", async () => {
    const w = await rig.seedWorld("unstated");
    const bill = await rig.createBill(w, [rig.line(w)]);
    await rig.receive(w, bill.id);
    expect(await rig.product(w)).toEqual({ stock: 30, avg: 22.6667 });
  });
});
