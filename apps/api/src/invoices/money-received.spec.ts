// W-2567: the reads the money-received rule makes. A business with no linked credit pays one extra read, never a second.
import { loadMoneyReceived } from "./money-received";

const fakeDb = (credits: unknown[]) => ({
  advancePayment: { findMany: jest.fn(async () => credits) },
  invoicePayment: {
    findMany: jest.fn(async () => [{ id: "pay-1", status: "PAID" }]),
    aggregate: jest.fn(async () => ({ _sum: { amount: 80 } })),
  },
});

describe("loadMoneyReceived", () => {
  it("no linked credit: one read, and the total is the stored aggregate", async () => {
    // an unlinked credit a mock hands back anyway is skipped
    const db = fakeDb([{ amount: 20, sourcePaymentId: null }]);
    const money = await loadMoneyReceived(db);
    expect(await money.total({})).toBe(80);
    expect(money.where({})).toMatchObject({ status: "PAID" });
    expect(money.amountOf({ id: "pay-1", amount: 80 })).toBe(80);
    expect(db.advancePayment.findMany).toHaveBeenCalledTimes(1);
    expect(db.invoicePayment.findMany).not.toHaveBeenCalled();
    expect(db.invoicePayment.aggregate).toHaveBeenCalledTimes(1);
  });

  it("a standing linked credit: its status read, then one read per total", async () => {
    const db = fakeDb([{ amount: 20, sourcePaymentId: "pay-1" }]);
    const money = await loadMoneyReceived(db);
    expect(db.invoicePayment.findMany).toHaveBeenCalledTimes(1);
    expect(await money.total({})).toBe(100);
    expect(db.invoicePayment.findMany).toHaveBeenCalledTimes(2);
    expect(money.amountOf({ id: "pay-1", status: "VOID", amount: 80 })).toBe(20);
  });
});
