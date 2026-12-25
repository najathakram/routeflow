/**
 * W-3005: a supplier payment sent twice with one Idempotency-Key, against real Postgres.
 * Collected only by `jest.db.config.js`; run with `npm run local:test:db`.
 */
import { IdempotencyService } from "../common/idempotency.service";
import { describeDb } from "../common/testing/db-spec";
import { VendorBillsController } from "./vendor-bills.controller";
import type { VendorBillsService } from "./vendor-bills.service";
import {
  setupBillUnitRig,
  type BillUnitWorld,
  type CreateWidget,
} from "./testing/bill-unit-db-rig";

const WIDGET: CreateWidget = (prisma, name, tenantId) =>
  prisma.product.create({
    data: { name, tenantId, unit: "ea", pricePerUnit: 10, currentStock: 0 },
  });

type Answer<K extends "recordPayment" | "recordSupplierPayment"> = Awaited<
  ReturnType<VendorBillsService[K]>
>;

describeDb("W-3005 a lost answer on a supplier payment — real Postgres", () => {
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

  /** A tenant with one bill of 500. */
  const world = async (label: string) => {
    const w = await rig.seedWorld(`p${(n += 1)}-${label}`);
    const bill = await rig.createBill(w, [rig.line(w)]);
    return { w, billId: bill.id as string };
  };
  const money = async (w: BillUnitWorld, billId: string) => {
    const bill = await rig.prisma.vendorBill.findUniqueOrThrow({ where: { id: billId } });
    const credit = await rig.prisma.supplierCredit.aggregate({
      where: { tenantId: w.tenantId },
      _count: true,
      _sum: { amount: true },
    });
    return {
      payments: await rig.prisma.billPayment.count({ where: { vendorBillId: billId } }),
      paid: Number(bill.totalPaid),
      credits: credit._count,
      credit: Number(credit._sum.amount ?? 0),
    };
  };
  const by = (w: BillUnitWorld) => ({ id: w.userId });

  it("(a) a part payment on a bill is saved once", async () => {
    const { w, billId } = await world("a");
    const body = { amount: 200, method: "CASH" };
    const send = () =>
      rig.inTenant<Answer<"recordPayment">>(w, () =>
        routes.recordPayment(billId, body, by(w), "a"),
      );
    const first = await send();
    const second = await send();
    expect(await money(w, billId)).toEqual({ payments: 1, paid: 200, credits: 0, credit: 0 });
    expect(second).toMatchObject({ id: billId, replayed: true });
    expect(second.payments).toHaveLength(1);
    expect(first.replayed).toBeUndefined();
  });

  const record = (w: BillUnitWorld, totalAmount: number, allocations: object[], key: string) =>
    rig.inTenant<Answer<"recordSupplierPayment">>(w, () =>
      routes.recordSupplierPayment(
        { supplierId: w.supplierId, totalAmount, method: "CASH", allocations },
        by(w),
        key,
      ),
    );

  it("(b) a part allocation through payments/record is saved once", async () => {
    const { w, billId } = await world("b");
    const allocations = [{ vendorBillId: billId, amount: 200 }];
    const first = await record(w, 200, allocations, "b");
    const second = await record(w, 200, allocations, "b");
    expect(second).toMatchObject({
      paymentGroupId: first.paymentGroupId,
      excess: 0,
      replayed: true,
    });
    expect(second.payments.map((p: any) => p.id)).toEqual(first.payments.map((p: any) => p.id));
    expect(second.bills).toEqual(first.bills);
    expect(first).not.toHaveProperty("id");
    expect(await money(w, billId)).toEqual({ payments: 1, paid: 200, credits: 0, credit: 0 });
  });

  it("(c) an amount kept as supplier credit is saved once", async () => {
    const { w, billId } = await world("c");
    const first = await record(w, 75, [], "c");
    const second = await record(w, 75, [], "c");
    expect(second).toEqual({ ...first, replayed: true });
    expect(await money(w, billId)).toEqual({ payments: 0, paid: 0, credits: 1, credit: 75 });
  });

  const part = (w: BillUnitWorld, billId: string, amount: number, key?: string) =>
    rig.inTenant(w, () => routes.recordPayment(billId, { amount, method: "CASH" }, by(w), key));

  it("two equal part payments are both saved, with two keys and with none", async () => {
    const { w, billId } = await world("two");
    await part(w, billId, 100, "one");
    await part(w, billId, 100, "two");
    await part(w, billId, 100);
    await part(w, billId, 100);
    await record(w, 25, [], undefined as never);
    await record(w, 25, [], undefined as never);
    expect(await money(w, billId)).toEqual({ payments: 4, paid: 400, credits: 2, credit: 50 });
  });

  it("the payment that settles the bill is given back, not refused as already paid", async () => {
    const { w, billId } = await world("full");
    await part(w, billId, 500, "full");
    expect(await part(w, billId, 500, "full")).toMatchObject({ status: "PAID", replayed: true });
  });

  it("one key with another amount is refused and writes nothing", async () => {
    const { w, billId } = await world("conflict");
    await part(w, billId, 100, "k");
    expect(await code(part(w, billId, 120, "k"))).toBe("SUPPLIER_PAYMENT_KEY_CONFLICT");
    expect((await money(w, billId)).paid).toBe(100);
  });

  it("a payment since moved to credit answers 410", async () => {
    const { w, billId } = await world("gone");
    const allocations = [{ vendorBillId: billId, amount: 100 }];
    const first = await record(w, 100, allocations, "g");
    await part(w, billId, 50, "h");
    const half = await rig.prisma.billPayment.findFirstOrThrow({
      where: { vendorBillId: billId, amount: 50 },
    });
    for (const id of [first.payments[0].id, half.id]) {
      await rig.inTenant(w, () => rig.bills.movePaymentToSupplierCredit(billId, id, w.userId));
    }
    expect(await code(record(w, 100, allocations, "g"))).toBe(
      "SUPPLIER_PAYMENT_REPLAY_TARGET_REMOVED",
    );
    expect(await code(part(w, billId, 50, "h"))).toBe("SUPPLIER_PAYMENT_REPLAY_TARGET_REMOVED");
  });

  it("kept as credit, then sent again with a bill: 409, the credit is still there", async () => {
    const { w, billId } = await world("credit-bill");
    await record(w, 75, [], "cb");
    expect(await code(record(w, 75, [{ vendorBillId: billId, amount: 75 }], "cb"))).toBe(
      "SUPPLIER_PAYMENT_KEY_CONFLICT",
    );
    expect(await money(w, billId)).toEqual({ payments: 0, paid: 0, credits: 1, credit: 75 });
  });

  it("a removed payment sent again with another body answers 410 on both routes", async () => {
    const { w, billId } = await world("gone-changed");
    const first = await record(w, 100, [{ vendorBillId: billId, amount: 100 }], "g");
    await part(w, billId, 50, "h");
    const half = await rig.prisma.billPayment.findFirstOrThrow({
      where: { vendorBillId: billId, amount: 50 },
    });
    for (const id of [first.payments[0].id, half.id]) {
      await rig.inTenant(w, () => rig.bills.movePaymentToSupplierCredit(billId, id, w.userId));
    }
    expect(await code(record(w, 100, [], "g"))).toBe("SUPPLIER_PAYMENT_REPLAY_TARGET_REMOVED");
    expect(await code(part(w, billId, 60, "h"))).toBe("SUPPLIER_PAYMENT_REPLAY_TARGET_REMOVED");
  });

  it("two bodies at the same time with one key (credit, bill): one saved, the other 409", async () => {
    const { w, billId } = await world("race-bodies");
    const answers = await Promise.all([
      code(record(w, 75, [], "rb")),
      code(record(w, 75, [{ vendorBillId: billId, amount: 75 }], "rb")),
    ]);
    expect(answers.sort()).toEqual(["SUPPLIER_PAYMENT_KEY_CONFLICT", "saved"]);
    const { paid, credit } = await money(w, billId);
    expect(paid + credit).toBe(75);
  });

  it.each([
    ["part", (w: BillUnitWorld, billId: string) => part(w, billId, 500, "race")],
    [
      "record",
      (w: BillUnitWorld, billId: string) =>
        record(w, 500, [{ vendorBillId: billId, amount: 500 }], "race"),
    ],
  ])("two at the same time with one key (%s): paid once, neither refused", async (label, send) => {
    const { w, billId } = await world(`race-${label}`);
    const answers: any[] = await Promise.all([send(w, billId), send(w, billId)]);
    expect(answers.filter((a) => a?.replayed)).toHaveLength(1);
    expect(await money(w, billId)).toMatchObject({ payments: 1, paid: 500 });
  });
});
