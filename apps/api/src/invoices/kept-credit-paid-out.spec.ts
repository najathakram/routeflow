/**
 * W-3415 + W-2102 + W-2330: kept credit was paid back to the customer in cash, then the check behind it bounced or its
 * payment was voided. The customer owes that money again, on an invoice that is never a sale.
 *
 * The real doors run (`setCheckStatus`, `voidPayment`, `runAdvanceBounce`) over a small in-memory database that applies the
 * `where` it is given, so every figure below is read back from rows, not from a call shape. The same cases on real Postgres:
 * kept-credit-undo.db.spec.ts and advance-bounce.db.spec.ts.
 */
jest.mock("../common/db-locks", () => ({
  ...jest.requireActual("../common/db-locks"),
  withAdvisoryLock: async (_o: unknown, fn: () => Promise<unknown>) => ({
    acquired: true,
    value: await fn(),
  }),
}));

import { counterPay } from "./counter-payment-guard";
import { loadCreditExposure } from "./credit-exposure";
import { getPaymentVoidImpact } from "./invoice-payments";
import { DAY, world, type Seed } from "./testing/kept-credit-memory-world";

beforeEach(() => {
  jest.spyOn(counterPay, "voidScope").mockResolvedValue(null as any);
});
afterEach(() => jest.restoreAllMocks());

const CASE = { check: 500, invoiceA: 300, refunds: [{ amount: 200 }] };

describe("W-3415: credit paid back in cash is owed again when its check fails", () => {
  it("1. the check bounces: 500.00 owed, sales stay 300.00", async () => {
    const w = world(CASE);
    expect([w.owes(), await w.sales()]).toEqual([0, [300, 300, 300, 300]]);
    const res = await w.bounce();
    expect(w.owes()).toBe(500);
    expect(await w.sales()).toEqual([300, 300, 300, 300]);
    const [charge] = w.charges();
    expect(charge).toMatchObject({
      customerId: "c-1",
      status: "SENT",
      total: 200,
      taxAmount: 0,
      feeForPaymentId: "paid-back:pay-a",
    });
    expect(w.t.invoiceItem.map((l) => [l.description, l.subtotal])).toEqual([
      ["Cash paid out on Dec 3. The payment it came from never arrived.", 200],
    ]);
    expect(res.check).toMatchObject({
      advances: [{ reconciled: true, expected: 0, actual: 0 }],
      paidBack: { amount: 200, invoice: { id: charge.id, invoiceNumber: "INV-2026-0099" } },
    });
  });

  it("2. the payment is voided as never arrived: 500.00 owed, not refused", async () => {
    const w = world(CASE);
    const res = await w.void();
    expect(w.owes()).toBe(500);
    expect(await w.sales()).toEqual([300, 300, 300, 300]);
    expect(res).toMatchObject({ reversedAdvanceIds: ["ap-1"], paidBack: { amount: 200 } });
  });

  it("2b. the web's route: the answer is the invoice, and names the new one", async () => {
    const w = world(CASE);
    const res = await w.remove();
    expect(w.owes()).toBe(500);
    expect(res).toMatchObject({
      id: "inv-a",
      paidBack: { amount: 200, invoice: { invoiceNumber: "INV-2026-0099" } },
    });
  });

  it("3. a check kept whole as credit bounces: the 200.00 paid back is owed", async () => {
    const w = world({ check: 500, refunds: [{ amount: 200 }] });
    const res = await w.bounceKept();
    expect(w.owes()).toBe(200);
    expect(await w.sales()).toEqual([0, 0, 0, 0]);
    expect(w.charges()[0].feeForPaymentId).toBe("paid-back:ap-1");
    expect(res).toMatchObject({ reopenedInvoiceCount: 0, paidBack: { amount: 200 } });
  });

  it.each(["bounce", "void"] as const)(
    "4. 50.00 used and 150.00 paid back, %s: 500.00 owed in all",
    async (door) => {
      const w = world({ ...CASE, usedOnB: 50, refunds: [{ amount: 150 }] });
      await w[door]();
      expect(w.owes()).toBe(500); // A 300, B 50, the charge 150
      expect(await w.sales()).toEqual([350, 350, 350, 350]);
    },
  );

  it("two pay-outs: one invoice, a line for each in date order", async () => {
    const w = world({
      ...CASE,
      refunds: [
        { amount: 79.9, tender: "CHECK", at: new Date("2026-12-05T18:00:00Z") },
        { amount: 120.1 },
        { amount: 60, status: "REQUESTED" }, // asked for, never paid
      ],
    });
    await w.bounce();
    expect(w.charges().map((i) => i.total)).toEqual([200]);
    expect(w.t.invoiceItem.map((l) => [l.description.split(".")[0], l.subtotal])).toEqual([
      ["Cash paid out on Dec 3", 120.1],
      ["Credit paid out on Dec 5", 79.9],
    ]);
  });

  it.each(["bounce", "void"] as const)(
    "5. nothing paid back, %s: no extra invoice",
    async (door) => {
      const w = world({ check: 500, invoiceA: 300 });
      const res = await w[door]();
      expect(w.charges()).toEqual([]);
      expect(w.reserveNext).not.toHaveBeenCalled();
      expect(w.owes()).toBe(300);
      expect(JSON.stringify(res)).not.toContain("paidBack");
    },
  );

  it("6. a balance that drifted with no refund row bills nothing, and still refuses a void", async () => {
    const drift = { check: 500, invoiceA: 300, balance: 150 };
    const w = world(drift);
    const res = await w.bounce();
    expect(w.charges()).toEqual([]);
    expect(res.check.advances).toMatchObject([{ reconciled: false, expected: 200, actual: 150 }]);

    const v = world(drift);
    const err: any = await v.void().catch((e: unknown) => e);
    expect(err.getResponse()).toMatchObject({
      code: "KEPT_CREDIT_UNRECONCILED",
      expectedCredit: 200,
      foundCredit: 150,
    });
    expect(v.t.invoicePayment[0].status).toBe("PAID");
  });

  it("6b. a balance that drifted beside a real refund: the refusal counts the refund, not the drift", async () => {
    const w = world({ ...CASE, refunds: [{ amount: 120 }], balance: 50 });
    const err: any = await w.void().catch((e: unknown) => e);
    expect(err.getResponse()).toMatchObject({
      code: "KEPT_CREDIT_UNRECONCILED",
      expectedCredit: 80,
      foundCredit: 50,
    });
    expect(err.getResponse().message).toContain("should have $80.00 unspent");
    expect(w.charges()).toEqual([]);
  });

  it.each([
    ["a walk-in", { isWalkIn: true }],
    ["a deleted customer", { deletedAt: DAY }],
    ["a supplier only", { supplierOnly: true }],
  ])("7. %s: the bounce works, no invoice, the amount is reported", async (_who, customer) => {
    const w = world({ ...CASE, customer });
    const res = await w.bounce();
    expect(w.t.invoicePayment[0]).toMatchObject({ status: "VOID", checkStatus: "BOUNCED" });
    expect(w.t.advancePayment[0]).toMatchObject({ balance: 0, reference: "1042:REVERSED" });
    expect(w.charges()).toEqual([]);
    expect(w.reserveNext).not.toHaveBeenCalled();
    expect(res.check.paidBack).toEqual({ amount: 200, invoice: null });
  });

  it("a second bounce of a leg of the same check bills nothing more", async () => {
    const w = world({ ...CASE });
    w.t.advancePayment[0].reference = "1042:REVERSED";
    w.t.advancePayment[0].balance = 0;
    await w.bounce();
    expect(w.charges()).toEqual([]);
  });
});

describe("W-2330: the dialog's paid-out figure is the refund rows", () => {
  const impact = (seed: Seed) => getPaymentVoidImpact(world(seed).deps, "inv-a", "pay-a");

  it("a paid refund is shown, and the credit reconciles", async () => {
    expect(await impact(CASE)).toMatchObject({
      paidOut: 200,
      paidOutBillable: true,
      reconciled: true,
    });
  });
  it("a drifted balance is not a refund", async () => {
    const r = await impact({ check: 500, invoiceA: 300, balance: 150 });
    expect(r.paidOut).toBeUndefined();
    expect(r.reconciled).toBe(false);
  });
  it("a customer who can't be billed is said so", async () => {
    expect(await impact({ ...CASE, customer: { isWalkIn: true } })).toMatchObject({
      paidOut: 200,
      paidOutBillable: false,
    });
  });
});

describe("the charge is debt, not a sale", () => {
  it("a returned-check fee's own invoice stays in sales", async () => {
    const w = world({ check: 500, invoiceA: 300 });
    w.t.invoice.push({ ...w.t.invoice[0], id: "fee", total: 25, feeForPaymentId: "pay-a" });
    expect(await w.sales()).toEqual([325, 325, 325, 325]);
  });

  it("the credit limit still counts it", async () => {
    const w = world(CASE);
    await w.bounce();
    expect((await loadCreditExposure(w.db, "c-1")).counted).toBe(500);
  });
});
