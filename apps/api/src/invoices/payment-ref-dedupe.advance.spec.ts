import { ConflictException } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { DEDUPE_STATUSES } from "@routeflow/pricing";
import { createPaymentRefGuard } from "./payment-ref-dedupe";
import { keyedPayment, advancePaymentKey } from "./payment-idempotency";

// The advisory lock is a DB concern (DB lane): a pass-through here.
jest.mock("../common/db-locks", () => ({
  ...jest.requireActual("../common/db-locks"),
  withAdvisoryLock: async (_o: unknown, fn: () => Promise<unknown>) => ({
    acquired: true,
    value: await fn(),
  }),
}));

const ADV = {
  id: "adv-1",
  amount: 75,
  reference: "chk 4411",
  receivedAt: new Date("2026-10-01T00:00:00Z"),
};
const PAY = {
  id: "pay-1",
  amount: 75,
  paidAt: new Date("2026-10-01T00:00:00Z"),
  paymentNumber: "PAY-1",
  paymentGroupId: null,
  reference: "CHK-4411",
  invoiceId: "inv-1",
  invoice: { invoiceNumber: "INV-1" },
};

function tx(opts: { advances?: unknown[]; payments?: unknown[]; walkIn?: boolean } = {}) {
  return {
    invoicePayment: { findMany: jest.fn().mockResolvedValue(opts.payments ?? []) },
    advancePayment: {
      findFirst: jest.fn().mockResolvedValue(null),
      findMany: jest.fn().mockResolvedValue(opts.advances ?? []),
    },
    customer: { findUnique: jest.fn().mockResolvedValue({ isWalkIn: !!opts.walkIn }) },
    invoice: { findUnique: jest.fn() },
    auditLog: { create: jest.fn() },
  } as any;
}

const input = { method: "CHECK" as const, reference: "CHK 4411", amount: 75, customerId: "c1" };

describe("AdvancePayment joins the payment-reference dedupe (SA-837b item 2, G4)", () => {
  it("advance -> advance: a second advance with the same customer, method, reference and amount is a 409", async () => {
    const err = await createPaymentRefGuard(input)
      .check(tx({ advances: [ADV] }))
      .catch((e) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect(err.getResponse().existingPayment).toMatchObject({ id: "adv-1", amount: 75 });
    expect(err.getResponse().existingPayment.invoiceId).toBeNull();
  });

  it("advance -> standalone/invoice payment: an invoice payment already carries the reference", async () => {
    const err = await createPaymentRefGuard(input)
      .check(tx({ payments: [PAY] }))
      .catch((e) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect(err.getResponse().existingPayment).toMatchObject({ id: "pay-1" });
  });

  it("standalone -> advance: a standalone payment whose reference an advance already carries is a 409", async () => {
    const err = await createPaymentRefGuard({ ...input, invoiceId: "inv-9" })
      .check(tx({ advances: [ADV] }))
      .catch((e) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect(err.getResponse().existingPayment.id).toBe("adv-1");
  });

  it("a different amount, or a walk-in, is not a duplicate", async () => {
    await expect(
      createPaymentRefGuard({ ...input, amount: 76 }).check(
        tx({ advances: [{ ...ADV, amount: 75 }] }),
      ),
    ).resolves.toBeUndefined();
    await expect(
      createPaymentRefGuard(input).check(tx({ advances: [ADV], walkIn: true })),
    ).resolves.toBeUndefined();
  });

  it("staff recordAnyway records the advance with exactly one audit row naming the advance", async () => {
    const t = tx({ advances: [ADV] });
    const guard = createPaymentRefGuard({
      ...input,
      opts: { refDedupe: { actor: "u1", role: "OPERATOR", recordAnyway: true } },
    });
    await guard.check(t);
    await guard.recorded(t, ["adv-2"], null);
    expect(t.auditLog.create).toHaveBeenCalledTimes(1);
    expect(t.auditLog.create.mock.calls[0][0].data).toMatchObject({
      userId: "u1",
      entityType: "advancePayment",
      entityId: "adv-2",
    });
  });

  it("the advance writer's keyedPayment runs the guard (it was skipped before)", async () => {
    const t = tx({ advances: [ADV] });
    const keyed = advancePaymentKey("c1", { amount: 75, method: "CHECK", reference: "CHK 4411" });
    const deps: any = { getTenantId: () => "t1", forTenant: () => ({}) };
    const err = await keyedPayment(deps, keyed, undefined, async (o: any) => {
      await o.claim(t);
      return { id: "never" };
    }).catch((e) => e);
    expect(err).toBeInstanceOf(ConflictException);
  });
});

describe("AdvancePayment has no status column (its dedupe set is 'every row')", () => {
  it("fails when a status-like column is added, so the new column must be classified here", () => {
    const fields = Object.values(Prisma.AdvancePaymentScalarFieldEnum);
    expect(fields.filter((f) => /status|void/i.test(f))).toEqual([]);
  });
});

// W-1900 W1900-1: an UNGROUPED row and the advance a cut kept from it (sourcePaymentId) are one payment event,
// matched at the whole, as a group's own excess is (SA-879). R = a CASH row cut 100.00 to 80.00, A = its 20.00 credit.
describe("W-1900: an ungrouped row plus its kept credit is one duplicate event", () => {
  const mkR = (over: Record<string, unknown> = {}) => ({
    id: "pay-r",
    amount: 80,
    paidAt: new Date("2026-10-01T00:00:00Z"),
    paymentNumber: "PAY-R",
    paymentGroupId: null,
    reference: "1001",
    invoiceId: "inv-1",
    status: "PAID",
    method: "CASH",
    invoice: { invoiceNumber: "INV-1", customerId: "c1" },
    ...over,
  });
  const mkA = (over: Record<string, unknown> = {}) => ({
    id: "adv-a",
    amount: 20,
    reference: "1001",
    receivedAt: new Date("2026-10-01T00:00:00Z"),
    sourcePaymentId: "pay-r",
    customerId: "c1",
    method: "CASH",
    ...over,
  });
  const R = mkR();

  // a where-clause evaluator for the shapes the guard writes: equality, { in }, { not }, nested relation, OR
  function matches(row: any, where: any): boolean {
    return Object.entries(where).every(([k, v]: [string, any]) => {
      if (k === "OR") return v.some((w: any) => matches(row, w));
      if (v && typeof v === "object" && Array.isArray(v.in)) return v.in.includes(row[k]);
      if (v && typeof v === "object" && "not" in v) return row[k] !== v.not;
      if (v && typeof v === "object") return matches(row[k] ?? {}, v);
      return row[k] === v;
    });
  }
  // answers each read by evaluating its where clause against the fixtures, so every filter the guard writes is tested
  function cutTx(fx: { payments?: any[]; advances?: any[] } = {}) {
    const t = tx();
    const payments = fx.payments ?? [R];
    const advances = fx.advances ?? [mkA()];
    t.invoicePayment.findMany.mockImplementation(async (a: any) =>
      payments.filter((p) => matches(p, a.where)),
    );
    t.advancePayment.findMany.mockImplementation(async (a: any) =>
      advances.filter((x) => matches(x, a.where)),
    );
    return t;
  }
  const cash = { method: "CASH" as const, reference: "1001", customerId: "c1" };
  const check = { ...cash, method: "CHECK" as const, amount: 100 };

  it("after a cut 100.00 to 80.00 + 20.00 on ungrouped ref 1001, a new 1001 at 100.00 is 409 DUPLICATE_PAYMENT_REF", async () => {
    const err = await createPaymentRefGuard({ ...cash, amount: 100 })
      .check(cutTx())
      .catch((e) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect(err.getResponse().code).toBe("DUPLICATE_PAYMENT_REF");
    expect(err.getResponse().existingPayment).toMatchObject({ id: "pay-r", amount: 100 });
    // guards: the row alone and the credit alone stay duplicates
    for (const amount of [80, 20])
      await expect(
        createPaymentRefGuard({ ...cash, amount }).check(cutTx()),
      ).rejects.toBeInstanceOf(ConflictException);
  });

  it("an ungrouped hit costs at most three reads and never reads by a null group", async () => {
    const t = cutTx();
    await createPaymentRefGuard({ ...cash, amount: 100 })
      .check(t)
      .catch(() => undefined);
    const reads =
      t.invoicePayment.findMany.mock.calls.length + t.advancePayment.findMany.mock.calls.length;
    expect(reads).toBeLessThanOrEqual(3);
    for (const [a] of t.invoicePayment.findMany.mock.calls)
      expect(a.where.paymentGroupId).not.toBeNull(); // a null group would read every ungrouped row of the tenant
    expect(JSON.stringify(t.invoicePayment.findMany.mock.calls)).not.toMatch(
      /"paymentGroupId":null/,
    );
  });

  it("the two linked reads are scoped by customer, method, sourcePaymentId and the live statuses", async () => {
    const t = cutTx();
    await createPaymentRefGuard({ ...cash, amount: 100 })
      .check(t)
      .catch(() => undefined);
    const advWhere = t.advancePayment.findMany.mock.calls.map(([a]: any) => a.where);
    expect(advWhere).toContainEqual(
      expect.objectContaining({
        customerId: "c1",
        method: "CASH",
        sourcePaymentId: { not: null },
      }),
    );
    const rowWhere = t.invoicePayment.findMany.mock.calls.map(([a]: any) => a.where);
    expect(rowWhere).toContainEqual(
      expect.objectContaining({
        id: { in: ["pay-r"] },
        method: "CASH",
        status: { in: [...DEDUPE_STATUSES] },
        invoice: { customerId: "c1" },
      }),
    );
  });

  it("an unrelated ungrouped row's date-matched advance never joins the event", async () => {
    // row 80.00 alone, a stray 20.00 advance with no source: 100.00 is no hit
    const t = cutTx({ advances: [mkA({ id: "adv-z", sourcePaymentId: null })] });
    await expect(createPaymentRefGuard({ ...cash, amount: 100 }).check(t)).resolves.toBeUndefined();
  });

  it("a one-row door collection with a linked over-collection matches at row plus advance", async () => {
    // the shape W-1899 D2 writes: one row, one advance linked to it; same rule, same answer
    await expect(
      createPaymentRefGuard({ ...cash, amount: 100 }).check(cutTx()),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  describe("is not a duplicate", () => {
    it("a voided row that still has its kept credit", async () => {
      const t = cutTx({ payments: [mkR({ status: "VOID" })] });
      await expect(
        createPaymentRefGuard({ ...cash, amount: 100 }).check(t),
      ).resolves.toBeUndefined();
    });

    it("an advance on c1 whose source row is on c2 (the moved-invoice case), either way round", async () => {
      const moved = cutTx({
        payments: [mkR({ invoice: { invoiceNumber: "INV-1", customerId: "c2" } })],
      });
      await expect(
        createPaymentRefGuard({ ...cash, amount: 100 }).check(moved),
      ).resolves.toBeUndefined();
      // the credit sits on c2 while the row is c1's: c1's guard must not read c2's advances
      const other = cutTx({ advances: [mkA({ customerId: "c2" })] });
      await expect(
        createPaymentRefGuard({ ...cash, amount: 100 }).check(other),
      ).resolves.toBeUndefined();
    });

    it("a CHECK attempt against a CASH row and its credit", async () => {
      await expect(createPaymentRefGuard(check).check(cutTx())).resolves.toBeUndefined();
    });

    it("a CHECK attempt where only the credit, or only the row, is CASH (each method filter alone)", async () => {
      const creditCash = cutTx({ payments: [mkR({ method: "CHECK" })] });
      await expect(createPaymentRefGuard(check).check(creditCash)).resolves.toBeUndefined();
      const rowCash = cutTx({ advances: [mkA({ method: "CHECK" })] });
      await expect(createPaymentRefGuard(check).check(rowCash)).resolves.toBeUndefined();
    });
  });
});
