/**
 * W-2018: a supplier bill receipt sent twice with one Idempotency-Key, against real Postgres.
 * Collected only by `jest.db.config.js`; run with `npm run local:test:db`.
 */
import { IdempotencyService } from "../common/idempotency.service";
import { describeDb } from "../common/testing/db-spec";
import { VendorBillsController } from "./vendor-bills.controller";
import {
  setupBillUnitRig,
  type BillUnitWorld,
  type CreateWidget,
} from "./testing/bill-unit-db-rig";

const WIDGET: CreateWidget = (prisma, name, tenantId) =>
  prisma.product.create({
    data: { name, tenantId, unit: "ea", pricePerUnit: 10, currentStock: 0 },
  });

describeDb("W-2018 a lost answer on a bill receipt — real Postgres", () => {
  let rig: Awaited<ReturnType<typeof setupBillUnitRig>>;
  let routes: any;
  let n = 0;
  const code = (p: Promise<unknown>) =>
    p.then(
      () => "saved",
      (e: any) => e.getResponse?.().code ?? e.message,
    );

  beforeAll(async () => {
    rig = await setupBillUnitRig(WIDGET);
    Object.assign(rig.bills as any, { idempotency: new IdempotencyService() });
    routes = new VendorBillsController(rig.bills);
  });
  afterAll(async () => rig.cleanup());

  /** A tenant with one draft bill: 10 of the widget at 50. */
  const world = async (label: string) => {
    const w = await rig.seedWorld(`r${(n += 1)}-${label}`);
    const bill = await rig.createBill(w, [rig.line(w)]);
    return { w, billId: bill.id as string, itemId: bill.items[0].id as string };
  };
  const receive = (w: BillUnitWorld, billId: string, body?: object, key?: string) =>
    rig.inTenant<any>(w, () => routes.receive(billId, body, { id: w.userId }, key));
  const books = async (w: BillUnitWorld, billId: string) => {
    const bill = await rig.prisma.vendorBill.findUniqueOrThrow({
      where: { id: billId },
      include: { items: true },
    });
    return {
      ...(await rig.product(w)),
      received: Number(bill.items[0].qtyReceived ?? 0),
      movements: await rig.prisma.stockMovement.count({ where: { tenantId: w.tenantId } }),
    };
  };
  const once = { stock: 4, avg: 50, received: 4, movements: 1 };
  const four = (itemId: string) => ({ items: [{ itemId, qty: 4 }] });

  it("a part receipt sent again is booked once and answers as the first did", async () => {
    const { w, billId, itemId } = await world("again");
    const first = await receive(w, billId, four(itemId), "a");
    const second = await receive(w, billId, four(itemId), "a");
    expect(await books(w, billId)).toEqual(once);
    expect(first.replayed).toBeUndefined();
    expect(second).toMatchObject({
      id: billId,
      status: "PARTIAL",
      gapsDetected: first.gapsDetected,
      landedCostUnplaceable: first.landedCostUnplaceable,
      replayed: true,
    });
  });

  it("a whole receipt sent again succeeds; without the key it says the goods are in", async () => {
    const { w, billId } = await world("whole");
    await receive(w, billId, {}, "w");
    expect(await receive(w, billId, {}, "w")).toMatchObject({ status: "RECEIVED", replayed: true });
    expect(await code(receive(w, billId, {}))).toBe("VENDOR_BILL_ALREADY_RECEIVED");
    expect(await code(receive(w, billId, {}, "other"))).toBe("VENDOR_BILL_ALREADY_RECEIVED");
    expect(await books(w, billId)).toMatchObject({ stock: 10, received: 10, movements: 1 });
  });

  it.each([4, 6])(
    "two at the same moment with one key (%i of 10): booked once, neither refused",
    async (qty) => {
      const { w, billId, itemId } = await world(`race${qty}`);
      const body = { items: [{ itemId, qty }] };
      const answers = await Promise.all([
        receive(w, billId, body, "r"),
        receive(w, billId, body, "r"),
      ]);
      expect(answers.filter((a) => a.replayed)).toHaveLength(1);
      expect(await books(w, billId)).toMatchObject({ stock: qty, received: qty, movements: 1 });
    },
  );

  // The twin that looked before the first committed, then met its "already received".
  it("a twin that finds the goods already in gets the first answer, not the refusal", async () => {
    const { w, billId } = await world("late");
    await receive(w, billId, {}, "t");
    jest.spyOn(IdempotencyService.prototype, "check").mockResolvedValueOnce(null);
    expect(await receive(w, billId, {}, "t")).toMatchObject({ replayed: true });
    expect(await books(w, billId)).toMatchObject({ stock: 10, movements: 1 });
  });

  it("4 and then 4 on purpose are both booked, with two keys and with none", async () => {
    const { w, billId, itemId } = await world("two");
    await receive(w, billId, four(itemId), "one");
    await receive(w, billId, four(itemId), "two");
    expect(await books(w, billId)).toMatchObject({ stock: 8, received: 8, movements: 2 });
    await receive(w, billId, { items: [{ itemId, qty: 1 }] });
    await receive(w, billId, { items: [{ itemId, qty: 1 }] });
    expect(await books(w, billId)).toMatchObject({ stock: 10, received: 10, movements: 4 });
  });

  it("one key with another quantity is refused and books nothing", async () => {
    const { w, billId, itemId } = await world("changed");
    await receive(w, billId, four(itemId), "c");
    expect(await code(receive(w, billId, { items: [{ itemId, qty: 6 }] }, "c"))).toBe(
      "VENDOR_BILL_RECEIVE_KEY_CONFLICT",
    );
    expect(await books(w, billId)).toEqual(once);
  });

  it("an acknowledge retry after a refusal goes through under the same key", async () => {
    const w = await rig.seedWorld(`r${(n += 1)}-ack`);
    const bill = await rig.createBill(w, [
      rig.line(w),
      rig.line(w, { productId: undefined, description: "Freight", qty: 1 }),
    ]);
    expect(await code(receive(w, bill.id, {}, "k"))).toBe("UNLINKED_ITEMS");
    await receive(w, bill.id, { acknowledgeUnlinked: true }, "k");
    expect(await rig.product(w)).toMatchObject({ stock: 10 });
  });

  it("'Receive anyway' saved, sent again without the flag: replayed, booked once", async () => {
    const w = await rig.seedWorld(`r${(n += 1)}-flag`);
    const bill = await rig.createBill(w, [
      rig.line(w),
      rig.line(w, { productId: undefined, description: "Freight", qty: 1 }),
    ]);
    const items = [{ itemId: bill.items.find((i: any) => i.productId).id, qty: 4 }];
    await receive(w, bill.id, { items, acknowledgeUnlinked: true }, "f");
    expect(await receive(w, bill.id, { items }, "f")).toMatchObject({ replayed: true });
    expect(await rig.product(w)).toMatchObject({ stock: 4 });
  });

  it("one key on another bill is refused, not answered with the first bill", async () => {
    const { w, billId } = await world("other-bill");
    const other = await rig.createBill(w, [rig.line(w)]);
    await receive(w, billId, {}, "same");
    expect(await code(receive(w, other.id, {}, "same"))).toBe("VENDOR_BILL_RECEIVE_KEY_CONFLICT");
  });

  it("a receipt on a bill since voided answers 410", async () => {
    const { w, billId, itemId } = await world("void");
    await receive(w, billId, four(itemId), "v");
    await rig.inTenant(w, () => rig.bills.voidBill(billId, w.userId));
    expect(await code(receive(w, billId, four(itemId), "v"))).toBe(
      "VENDOR_BILL_RECEIVE_REPLAY_TARGET_REMOVED",
    );
  });

  it("a receipt since undone answers 410 and puts nothing back", async () => {
    const { w, billId, itemId } = await world("gone");
    await receive(w, billId, four(itemId), "g");
    await rig.inTenant(w, () => rig.bills.revertToDraft(billId, w.userId));
    expect(await code(receive(w, billId, four(itemId), "g"))).toBe(
      "VENDOR_BILL_RECEIVE_REPLAY_TARGET_REMOVED",
    );
    expect(await books(w, billId)).toMatchObject({ stock: 0, received: 0 });
  });

  it("a receipt undone and received anew counts as received", async () => {
    const { w, billId, itemId } = await world("anew");
    await receive(w, billId, four(itemId), "g");
    await rig.inTenant(w, () => rig.bills.revertToDraft(billId, w.userId));
    await receive(w, billId, { items: [{ itemId, qty: 3 }] }, "new");
    expect(await code(receive(w, billId, four(itemId), "g"))).toBe(
      "VENDOR_BILL_RECEIVE_KEY_CONFLICT",
    );
    // Receipt, its reversal, the new receipt: the late press wrote none.
    expect(await books(w, billId)).toMatchObject({ stock: 3, received: 3, movements: 3 });
  });
});
