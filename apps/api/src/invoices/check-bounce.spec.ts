/**
 * W-1473 C3 (R-834) unit pins: T9 the lock order of a check bounce and T10 the null-reference reversal stamp.
 */
const calls: string[] = [];

jest.mock("../common/db-locks", () => {
  const actual = jest.requireActual("../common/db-locks");
  return {
    ...actual,
    withAdvisoryLock: jest.fn(async (opts: any, fn: () => Promise<unknown>) => {
      calls.push(`advisory:${opts.family}:${opts.key}`);
      return { acquired: true, value: await fn() };
    }),
  };
});

import { counterPay } from "./counter-payment-guard";
import { lockCheckBounceInTx, runCheckStatusTx, type BouncePlan } from "./check-bounce";
import { reverseAdvanceBalanceInTx } from "../customers/advance-balance-write";

const SET = {
  clickedId: "p-a",
  customerId: "cust-1",
  advanceIds: ["ap-1"],
  useIds: ["u-1"],
  // the clicked row's invoice and the use's; the group's other row (p-b on inv-b) is read for A3 only
  invoiceIds: ["inv-a", "inv-c"],
};

/** A tx whose raw statements and reads land in `calls`, and whose re-read returns `SET` again. */
function fakeTx(reread = SET) {
  const rowOf = (id: string) => ({
    id,
    invoiceId: id === "p-a" ? "inv-a" : id === "p-b" ? "inv-b" : "inv-c",
    paymentGroupId: "g-1",
    method: id === "u-1" ? "ADVANCE" : "CHECK",
    reference: "CHK 1",
    status: "PAID",
    paidAt: null,
    amount: 1,
    invoice: { customerId: "cust-1", status: "PAID" },
  });
  return {
    $executeRaw: jest.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const sql = strings.join("?").replace(/\s+/g, " ").trim();
      const ids = values.flatMap((v: any) => v?.values ?? [v]);
      calls.push(`raw:${sql.match(/FROM "(\w+)"/)?.[1]}:${ids.join(",")}`);
      return 0;
    }),
    invoicePayment: {
      findFirst: jest.fn(async () => rowOf(reread.clickedId)),
      findMany: jest.fn(async (args: any) =>
        args.where.paymentGroupId ? [rowOf("p-a"), rowOf("p-b")] : [rowOf("u-1")],
      ),
    },
    advancePayment: {
      findMany: jest.fn(async () => reread.advanceIds.map((id) => ({ id }))),
    },
  };
}

describe("W-1473 C3 check bounce: lock order (T9)", () => {
  beforeEach(() => {
    calls.length = 0;
    jest.spyOn(counterPay, "lock").mockImplementation(async (_tx: any, scope: any) => {
      if (scope) calls.push(`counter:${scope.registerKey}`);
    });
  });
  afterEach(() => jest.restoreAllMocks());

  it("advisory order-merge -> plan -> transaction -> counter locks (sorted) -> one sorted Invoice FOR UPDATE -> advance FOR UPDATE", async () => {
    const scopes: Record<string, unknown> = {
      "inv-a": { tenantId: "t", registerKey: "reg-b", counterSale: false, orderId: "o-a" },
      "inv-c": { tenantId: "t", registerKey: "reg-a", counterSale: true, orderId: "o-c" },
    };
    jest.spyOn(counterPay, "voidScope").mockImplementation(async (_p: any, id: string) => {
      calls.push(`plan:${id}`);
      return scopes[id] as any;
    });
    const tx = fakeTx();
    const prisma = {
      forTenant: () => tx,
      tenantTransaction: async (fn: (t: unknown) => unknown) => {
        calls.push("tx:open");
        return fn(tx);
      },
    } as any;
    await runCheckStatusTx(
      prisma,
      { paymentId: "p-a", by: {} as any, status: "BOUNCED" },
      (t, _a, plan) => lockCheckBounceInTx(t, plan as BouncePlan),
    );
    expect(calls).toEqual([
      "advisory:order-merge:cust-1",
      // T5: the plan is read under the customer lock, so an apply that holds it is either in the plan or waits.
      "plan:inv-a",
      "plan:inv-c",
      "tx:open",
      "counter:reg-a",
      "counter:reg-b",
      "raw:Invoice:inv-a,inv-c",
      "raw:AdvancePayment:ap-1",
    ]);
  });

  it("a set that changed under the locks is a retryable 409, never a silent widen", async () => {
    const plan: BouncePlan = { set: { ...SET, advanceIds: [] }, scopes: new Map() };
    const err: any = await lockCheckBounceInTx(fakeTx(), plan).catch((e) => e);
    expect(err?.getStatus?.()).toBe(409);
    expect(err.getResponse()).toMatchObject({ code: "ADVANCE_BALANCE_CHANGED" });
  });

  it("no plan (any other status): no advisory lock, the body runs as before", async () => {
    const prisma = {
      forTenant: () => fakeTx(),
      tenantTransaction: async (fn: (t: unknown) => unknown) => fn({}),
    } as any;
    await runCheckStatusTx(
      prisma,
      { paymentId: "p-a", by: {} as any, status: "CLEARED" },
      async (_t, _a, plan) => calls.push(`body:${plan}`),
    );
    expect(calls).toEqual(["body:null"]);
  });
});

describe("W-1473 C3 reversal stamp (T10)", () => {
  // W-1504 PR-3a wiring: the writer also locks the row for its before figure and writes the advance's audit row.
  const advTx = (updateMany: jest.Mock) => ({
    $queryRaw: jest.fn().mockResolvedValue([{ tenantId: "t", balance: 100 }]),
    advancePayment: { updateMany },
    auditLog: { create: jest.fn() },
  });

  it("a null reference stamps ':REVERSED', never 'null:REVERSED'", async () => {
    const updateMany = jest.fn().mockResolvedValue({ count: 1 });
    await reverseAdvanceBalanceInTx(
      advTx(updateMany),
      { id: "ap-1", balance: 100, reference: null },
      { refs: [] },
    );
    expect(updateMany.mock.calls[0][0].data).toEqual({ balance: 0, reference: ":REVERSED" });
  });

  it("a set reference keeps its text before the suffix", async () => {
    const updateMany = jest.fn().mockResolvedValue({ count: 1 });
    await reverseAdvanceBalanceInTx(
      advTx(updateMany),
      { id: "ap-1", balance: 100, reference: "CHK 1" },
      { refs: [] },
    );
    expect(updateMany.mock.calls[0][0].data.reference).toBe("CHK 1:REVERSED");
  });
});
