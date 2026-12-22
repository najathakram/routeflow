import { restatedOf } from "../orders/order-edit-invoice-sync";
import { newExcessMoves } from "./excess-to-credit";
import { settleRestatedMoneyInTx } from "./restated-money";

/** The money paths run against a real database in `excess-to-credit.db.spec.ts`; here: who may, and when nothing runs. */
describe("W-2591: settleRestatedMoneyInTx", () => {
  const run = async (o: {
    user?: { sub?: string; role?: string };
    from?: number;
    sale?: boolean;
    picked?: number;
    payments?: Array<{ method: string; status: string; amount: number }>;
  }) => {
    const settle = jest.fn();
    const calls: string[] = [];
    const readInvoice = jest.fn(async () => void calls.push("own credit"));
    settle.mockImplementation(async () => void calls.push("settle"));
    const tx = {
      orderCreditNote: { count: jest.fn().mockResolvedValue(o.picked ?? 0) },
      $executeRaw: jest.fn(async () => void calls.push("lock")),
      invoice: {
        findMany: jest
          .fn()
          .mockResolvedValue([
            { id: "i1", status: "PAID", total: 100, payments: o.payments ?? [] },
          ]),
        findUnique: readInvoice,
      },
      tenantConfig: { findUnique: jest.fn().mockResolvedValue({ timezone: "America/Chicago" }) },
    };
    await settleRestatedMoneyInTx(tx, {
      deps: { creditNotes: { settleOrderCreditsInTx: settle } },
      orderId: "o1",
      tenantId: "t1",
      sale: o.sale,
      user: o.user,
      excess: newExcessMoves(o.user ?? {}),
      rebuilt: [{ id: "i1", total: 100, restatedFrom: { total: o.from ?? 60 } }],
    });
    return { settled: settle.mock.calls.length, raised: readInvoice.mock.calls.length, calls };
  };

  it.each([
    ["a tenant admin", { sub: "u", role: "TENANT_ADMIN" }, 1],
    ["an operator", { sub: "u", role: "OPERATOR" }, 1],
    ["a driver", { sub: "u", role: "DRIVER" }, 0],
    ["a buyer", { sub: "u", role: "CUSTOMER" }, 0],
    ["a job with no user", undefined, 0],
    ["a role with no person", { role: "TENANT_ADMIN" }, 0],
  ])("a raise by %s looks for the invoice's own credit: %s", async (_who, user, raised) => {
    expect((await run({ user })).raised).toBe(raised);
  });

  it("a total that did not go up uses no credit", async () => {
    const user = { sub: "u", role: "TENANT_ADMIN" };
    expect((await run({ user, from: 100 })).raised).toBe(0);
    expect((await run({ user, from: 120 })).raised).toBe(0);
  });

  it("a memo picked on the order: every invoice save settles it, its locks before own credit is drawn", async () => {
    const user = { sub: "u", role: "TENANT_ADMIN" };
    expect((await run({ user, sale: true, picked: 1 })).calls).toEqual([
      ...["lock", "lock", "lock"], // Order, Invoice, CreditNote: held before the advance's row (ROW_LOCK_ORDER)
      "own credit",
      "settle",
    ]);
    // a cut or the same total settles it too: the memo may have money again (a bounced check, a cut elsewhere)
    for (const from of [100, 120])
      expect((await run({ user, sale: true, picked: 1, from })).calls).toEqual([
        ...["lock", "lock", "lock"],
        "settle",
      ]);
    // the order page may be changing the choice in the same save; no memo picked
    expect((await run({ user, picked: 1 })).calls).toEqual(["own credit"]);
    expect((await run({ user, sale: true })).calls).toEqual(["own credit"]);
  });

  it("the settle runs only when credit is applied AND the invoice is past its total", async () => {
    const pay = (method: string, amount: number) => ({ method, status: "PAID", amount });
    expect((await run({ payments: [pay("CASH", 120)] })).settled).toBe(0);
    expect((await run({ payments: [pay("CASH", 50), pay("ADVANCE", 50)] })).settled).toBe(0);
    expect((await run({ payments: [pay("CASH", 60), pay("ADVANCE", 50)] })).settled).toBe(1);
    expect((await run({ payments: [pay("CASH", 60), pay("CREDIT_NOTE", 50)] })).settled).toBe(1);
  });
});

describe("W-2591: the edit's answer names every money move", () => {
  const row = {
    id: "i1",
    status: "PAID",
    total: 100,
    restatedFrom: { total: 100, status: "PAID" },
  };

  it("an overpaid invoice whose total stayed still reports the credit it made", () => {
    expect(restatedOf([{ ...row, creditCreated: 20 }])).toEqual([
      expect.objectContaining({ totalBefore: 100, totalAfter: 100, creditCreated: 20 }),
    ]);
  });

  it("an invoice whose total stayed and a picked memo paid is reported", () => {
    expect(restatedOf([{ ...row, memoUsed: 30 }])).toEqual([
      expect.objectContaining({ totalBefore: 100, totalAfter: 100, memoUsed: 30 }),
    ]);
  });

  it("the same total and no money moved is still not reported", () => {
    expect(restatedOf([row])).toEqual([]);
  });
});
