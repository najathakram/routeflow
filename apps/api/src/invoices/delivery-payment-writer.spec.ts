/**
 * W-1899 PR W1899-2 (panel decision 2026-12-10, D2): the driver's door collection links its over-collection to its first
 * row, and groups its rows when one customer's stop takes money on two or more invoices. Fakes only (the database half is
 * `delivery-payment-writer.db.spec.ts`).
 *
 * The truth table under test (customers x rows x over-collection -> paymentGroupId, sourcePaymentId):
 *   1 customer, 2+ rows   -> one shared random group id on every row; advance (if any) linked to the first row
 *   1 customer, 1 row     -> no group; advance (if any) linked to that row
 *   1 customer, 0 rows    -> advance unlinked (nothing to link)
 *   2+ customers          -> no group and no advance
 */
import { Prisma } from "@prisma/client";
import { TEST_RECORDER } from "../common/testing/test-recorder";
import { AfterCommit } from "../common/after-commit";
import { recordDeliveryPayment, type DeliveryPaymentDeps } from "./delivery-payment-writer";

jest.mock("../common/tenant-time-zone", () => ({
  tenantTimeZone: jest.fn().mockResolvedValue("UTC"),
}));
jest.mock("./confirmed-basis", () => ({
  flagUnconfirmedOverReserved: jest.fn().mockResolvedValue([]),
}));
const createAdvanceInTx = jest.fn();
jest.mock("../customers/advance-balance-write", () => ({
  createAdvanceInTx: (...args: unknown[]) => createAdvanceInTx(...args),
  doorAdvanceAudit: jest.fn().mockReturnValue({ refs: [], via: "DRIVER" }),
}));

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const RUN = { runId: "run-1", stopId: "stop-1" };

type Inv = { id: string; customerId: string; total: number };

/** A fake tx: `invoices` are the stop's payable invoices (SENT, nothing paid yet). */
function fakeTx(invoices: Inv[], orderCustomers: string[] = []) {
  let n = 0;
  const tx: any = {
    invoice: {
      findMany: jest.fn(async (args: any) =>
        args.select?.total
          ? invoices.map((i) => ({
              ...i,
              status: "SENT",
              dueDate: null,
              invoiceNumber: `INV-${i.id}`,
              orderId: `ord-${i.id}`,
              tenantId: "t-1",
              issueDate: new Date(`2026-11-0${invoices.indexOf(i) + 1}T00:00:00Z`),
              createdAt: new Date("2026-11-01T00:00:00Z"),
            }))
          : invoices.map((i) => ({ id: i.id, customerId: i.customerId })),
      ),
      update: jest.fn().mockResolvedValue({}),
    },
    invoicePayment: {
      findMany: jest.fn().mockResolvedValue([]),
      create: jest.fn(async ({ data }: any) => ({
        id: `pay-${(n += 1)}`,
        tenantId: "t-1",
        ...data,
      })),
    },
    auditLog: { create: jest.fn().mockResolvedValue({}) },
    order: { findMany: jest.fn(async () => orderCustomers.map((customerId) => ({ customerId }))) },
    $executeRaw: jest.fn().mockResolvedValue(1),
  };
  return tx;
}

const deps = (): DeliveryPaymentDeps => ({
  prisma: { getTenantId: () => "t-1" } as any,
  gateway: { emitInvoiceUpdated: jest.fn() } as any,
  commissionEngine: { syncInvoiceCommissionSafe: jest.fn().mockResolvedValue(undefined) } as any,
  nextPaymentNumberInTx: jest.fn().mockResolvedValue("PAY-1"),
});

const run = (tx: any, amount: number, orderIds = ["ord-1"], ctx: any = RUN) =>
  recordDeliveryPayment(
    deps(),
    tx,
    new AfterCommit(),
    orderIds,
    amount,
    "CASH",
    null,
    null,
    TEST_RECORDER,
    ctx,
  );

const groupIds = (tx: any) =>
  tx.invoicePayment.create.mock.calls.map((c: any[]) => c[0].data.paymentGroupId ?? null);
const advanceData = () => createAdvanceInTx.mock.calls[0][1];

describe("W-1899 W1899-2: the door collection's group and link", () => {
  beforeEach(() => createAdvanceInTx.mockReset().mockResolvedValue({ id: "adv-1" }));

  it("two invoices of one customer: every row carries one shared non-null group id", async () => {
    const tx = fakeTx([
      { id: "a", customerId: "c-1", total: 100 },
      { id: "b", customerId: "c-1", total: 100 },
    ]);
    const r = await run(tx, 150);
    expect(r.paymentIds).toEqual(["pay-1", "pay-2"]);
    const ids = groupIds(tx);
    expect(ids[0]).toMatch(UUID);
    expect(ids).toEqual([ids[0], ids[0]]);
    expect(createAdvanceInTx).not.toHaveBeenCalled();
  });

  it("two rows and an over-collection: the advance is linked to the first written row", async () => {
    const tx = fakeTx([
      { id: "a", customerId: "c-1", total: 100 },
      { id: "b", customerId: "c-1", total: 100 },
    ]);
    const r = await run(tx, 250);
    expect(r).toMatchObject({ applied: 200, excess: 50, advancePaymentId: "adv-1" });
    expect(advanceData()).toMatchObject({
      customerId: "c-1",
      amount: 50,
      balance: 50,
      reference: "RUN:run-1:STOP:stop-1",
      sourcePaymentId: r.paymentIds[0],
    });
    const ids = groupIds(tx);
    expect(ids[0]).toMatch(UUID);
    expect(ids[1]).toBe(ids[0]);
  });

  it("a one-row collection writes no group, and its advance is linked to that row", async () => {
    const tx = fakeTx([{ id: "a", customerId: "c-1", total: 100 }]);
    const r = await run(tx, 130);
    expect(r.paymentIds).toEqual(["pay-1"]);
    expect(groupIds(tx)).toEqual([null]);
    expect(tx.invoicePayment.create.mock.calls[0][0].data).not.toHaveProperty("paymentGroupId");
    expect(advanceData()).toMatchObject({ amount: 30, sourcePaymentId: "pay-1" });
  });

  it("a collection that wrote no row keeps an unlinked advance and writes no group", async () => {
    const tx = fakeTx([], ["c-1"]); // nothing payable: the whole amount is excess, customer from the order
    const r = await run(tx, 30);
    expect(r).toMatchObject({ applied: 0, excess: 30, paymentIds: [] });
    expect(tx.invoicePayment.create).not.toHaveBeenCalled();
    expect(advanceData().sourcePaymentId).toBeNull();
  });

  it("a stop with two customers writes no group and no advance", async () => {
    const tx = fakeTx([
      { id: "a", customerId: "c-1", total: 100 },
      { id: "b", customerId: "c-2", total: 100 },
    ]);
    const r = await run(tx, 250);
    expect(r).toMatchObject({ applied: 200, excess: 50, advancePaymentId: null });
    expect(groupIds(tx)).toEqual([null, null]);
    expect(createAdvanceInTx).not.toHaveBeenCalled();
  });

  const lineActions = (tx: any) => tx.auditLog.create.mock.calls.map((c: any) => c[0].data.action);

  it("W-2963: one customer's split is one Activity line; two customers' rows are two", async () => {
    const one = fakeTx([
      { id: "a", customerId: "c-1", total: 100 },
      { id: "b", customerId: "c-1", total: 100 },
    ]);
    await run(one, 200);
    expect(lineActions(one)).toEqual(["payment.recorded", "payment.recorded-part"]);
    const two = fakeTx([
      { id: "a", customerId: "c-1", total: 100 },
      { id: "b", customerId: "c-2", total: 100 },
    ]);
    await run(two, 200);
    expect(lineActions(two)).toEqual(["payment.recorded", "payment.recorded"]);
  });

  it("each collection gets its own group id", async () => {
    const mk = () =>
      fakeTx([
        { id: "a", customerId: "c-1", total: 100 },
        { id: "b", customerId: "c-1", total: 100 },
      ]);
    const t1 = mk();
    const t2 = mk();
    await run(t1, 200);
    await run(t2, 200);
    expect(groupIds(t1)[0]).not.toBe(groupIds(t2)[0]);
  });

  it("the lock statement and the Prisma join are untouched (still one id-sorted lock)", async () => {
    const tx = fakeTx([
      { id: "b", customerId: "c-1", total: 100 },
      { id: "a", customerId: "c-1", total: 100 },
    ]);
    await run(tx, 200);
    // the history lines' SAVEPOINT statements are not locks
    const locks = tx.$executeRaw.mock.calls.filter((c: any) => !String(c[0]).includes("SAVEPOINT"));
    expect(locks).toHaveLength(1);
    const [, ...values] = locks[0];
    expect(values[0]).toEqual(Prisma.join(["a", "b"]));
  });
});
