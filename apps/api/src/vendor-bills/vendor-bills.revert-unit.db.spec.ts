/**
 * W-2213 P2 against real Postgres: a draft line switched between piece and box, received, then
 * reverted, restores stock and average cost exactly (the reversal runs at the factor it came in at).
 * Collected only by `jest.db.config.js`; run with `npm run local:test:db`.
 */
import { describeDb } from "../common/testing/db-spec";
import { setupBillUnitRig } from "./testing/bill-unit-db-rig";

describeDb("W-2213 switch, receive, revert — real Postgres", () => {
  let rig: Awaited<ReturnType<typeof setupBillUnitRig>>;
  beforeAll(async () => {
    rig = await setupBillUnitRig();
  });
  afterAll(() => rig.cleanup());

  const edit = (w: any, billId: string, itemId: string, over: Record<string, unknown>) =>
    rig.inTenant(w, () =>
      rig.bills.update(
        billId,
        { items: [rig.line(w, { id: itemId, ...over })] } as never,
        w.userId,
      ),
    );

  // Stock is exact. The average is 4 dp: reversing a rounded 9.7143 lands on 9.0001, the existing
  // reversal rounding, so the pin is "within a hundredth of a cent", not equality.
  const expectRestored = async (w: any) => {
    const p = await rig.product(w);
    expect(p.stock).toBe(20);
    expect(p.averageCost).toBeCloseTo(9, 3);
  };

  it("switch, receive, revert restores", async () => {
    const w = await rig.seedWorld("switch");
    const bill = await rig.createBill(w, [rig.line(w, { unitCost: 10, unitLabel: "Piece" })]);
    // Piece -> Box of 5, same qty: the web sends no label for a box.
    await edit(w, bill.id, bill.items[0].id, { packSize: 5, unitCost: 50 });
    await rig.receive(w, bill.id);
    expect(await rig.product(w)).toEqual({ stock: 70, averageCost: 9.7143 });
    await rig.inTenant(w, () => rig.bills.revertToDraft(bill.id, w.userId));
    await expectRestored(w);
  });

  it("an unstated draft line switched to Piece receives its pieces and reverts", async () => {
    const w = await rig.seedWorld("stated");
    const bill = await rig.createBill(w, [rig.line(w, { unitCost: 10 })]);
    await edit(w, bill.id, bill.items[0].id, { unitCost: 10, unitLabel: "Piece" });
    const stored = await rig.prisma.vendorBillItem.findMany({ where: { vendorBillId: bill.id } });
    expect(stored.map((i) => i.unitLabel)).toEqual(["Piece"]);
    await rig.receive(w, bill.id);
    expect(await rig.product(w)).toEqual({ stock: 30, averageCost: 9.3333 });
    await rig.inTenant(w, () => rig.bills.revertToDraft(bill.id, w.userId));
    await expectRestored(w);
  });
});
