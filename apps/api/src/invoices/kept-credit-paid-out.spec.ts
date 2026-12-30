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

import { roundMoney } from "@routeflow/pricing";
import { buyerSpendTotal } from "../buyer/buyer-spend";
import {
  fetchAccrualNetSales,
  fetchAccrualNetSalesByCustomer,
  fetchAccrualNetSalesByCustomerRows,
} from "../common/invoiced-sales";
import { AdvanceBounceController } from "./advance-bounce.controller";
import { counterPay } from "./counter-payment-guard";
import { loadCreditExposure } from "./credit-exposure";
import { getPaymentVoidImpact, setCheckStatus, voidPayment } from "./invoice-payments";

type Row = Record<string, any>;
const DAY = new Date("2026-12-03T18:00:00Z");
const BY = { sub: "u-1", role: "TENANT_ADMIN", tenantId: "t-1" } as any;

const cmp = (v: any) => (v instanceof Date ? v.getTime() : v);

/** SQL's three values: null is "unknown", as a NULL column gives to LIKE, <> and NOT. */
function matches(row: Row, where: Row, rel: (row: Row, key: string) => Row | null): boolean | null {
  const and = (xs: Array<boolean | null>) =>
    xs.includes(false) ? false : xs.includes(null) ? null : true;
  const or = (xs: Array<boolean | null>) =>
    xs.includes(true) ? true : xs.includes(null) ? null : false;
  const not = (x: boolean | null) => (x === null ? null : !x);
  const list = (x: any) => (Array.isArray(x) ? x : [x]);
  return and(
    Object.entries(where ?? {}).map(([key, c]) => {
      if (c === undefined) return true;
      if (key === "AND") return and(list(c).map((w) => matches(row, w, rel)));
      if (key === "OR") return or(list(c).map((w) => matches(row, w, rel)));
      if (key === "NOT") return not(and(list(c).map((w) => matches(row, w, rel))));
      if (key === "invoice" || key === "order") {
        const other = rel(row, key);
        return other ? matches(other, c, rel) : false;
      }
      const v = cmp(row[key] ?? null);
      if (c === null) return v === null;
      if (typeof c !== "object" || c instanceof Date) return v === null ? null : v === cmp(c);
      return and(
        Object.entries(c).map(([op, a]: [string, any]) => {
          if (op === "not" && a === null) return v !== null;
          if (v === null) return null;
          if (op === "not") return v !== cmp(a);
          if (op === "in") return a.includes(v);
          if (op === "notIn") return !a.includes(v);
          if (op === "startsWith") return String(v).startsWith(a);
          if (op === "endsWith") return String(v).endsWith(a);
          if (op === "gte") return v >= cmp(a);
          if (op === "gt") return v > cmp(a);
          if (op === "lte") return v <= cmp(a);
          if (op === "lt") return v < cmp(a);
          throw new Error(`fake: unsupported ${key}.${op}`);
        }),
      );
    }),
  );
}

type Seed = {
  /** What the check was for, and what of it paid invoice A (0: the whole check was kept as credit). */
  check: number;
  invoiceA?: number;
  usedOnB?: number;
  refunds?: Array<{ amount: number; tender?: string; at?: Date; status?: string }>;
  /** The stored balance, when it does not follow from the rows. */
  balance?: number;
  customer?: Row;
};

function world(seed: Seed) {
  const a = seed.invoiceA ?? 0;
  const kept = roundMoney(seed.check - a);
  const usedOnB = seed.usedOnB ?? 0;
  const refunds = seed.refunds ?? [];
  const paid = refunds.filter((r) => (r.status ?? "PAID") === "PAID");
  const inv = (id: string, total: number): Row => ({
    id,
    tenantId: "t-1",
    customerId: "c-1",
    invoiceNumber: id.toUpperCase(),
    status: total > 0 ? "PAID" : "SENT",
    subtotal: total,
    total,
    taxAmount: 0,
    issueDate: DAY,
    dueDate: new Date("2027-01-03"),
    paidAt: DAY,
    orderId: null,
    legacyDocumentId: null,
    feeForPaymentId: null,
  });
  const t: Record<string, Row[]> = {
    customer: [
      {
        id: "c-1",
        tenantId: "t-1",
        deletedAt: null,
        supplierOnly: false,
        isWalkIn: false,
        ...seed.customer,
      },
    ],
    invoice: [...(a ? [inv("inv-a", a)] : []), ...(usedOnB ? [inv("inv-b", usedOnB)] : [])],
    invoiceItem: [],
    invoicePayment: [
      ...(a
        ? [
            {
              id: "pay-a",
              invoiceId: "inv-a",
              amount: a,
              method: "CHECK",
              status: "PAID",
              checkStatus: "RECORDED",
              paymentGroupId: null,
              paidAt: DAY,
              reference: "1042",
            },
          ]
        : []),
      ...(usedOnB
        ? [
            {
              id: "use-b",
              invoiceId: "inv-b",
              amount: usedOnB,
              method: "ADVANCE",
              status: "PAID",
              checkStatus: null,
              paymentGroupId: null,
              paidAt: DAY,
              advancePaymentId: "ap-1",
            },
          ]
        : []),
    ],
    advancePayment: [
      {
        id: "ap-1",
        tenantId: "t-1",
        customerId: "c-1",
        amount: kept,
        balance:
          seed.balance ?? roundMoney(kept - usedOnB - paid.reduce((s, r) => s + r.amount, 0)),
        method: "CHECK",
        reference: "1042",
        notes: null,
        sourcePaymentId: a ? "pay-a" : null,
        legacyDocumentId: null,
      },
    ],
    customerRefund: refunds.map((r, i) => ({
      id: `ref-${i + 1}`,
      tenantId: "t-1",
      customerId: "c-1",
      advancePaymentId: "ap-1",
      status: "PAID",
      tender: "CASH",
      refundedAt: r.at ?? DAY,
      ...r,
    })),
    auditLog: [],
  };
  const rel = (row: Row, key: string) =>
    (key === "invoice" ? t.invoice.find((i) => i.id === row.invoiceId) : null) ?? null;
  const joined = (name: string, row: Row): Row => ({
    ...row,
    ...(name === "invoicePayment" && { invoice: rel(row, "invoice") }),
    ...(name === "invoice" && {
      payments: t.invoicePayment.filter((p) => p.invoiceId === row.id),
      items: t.invoiceItem.filter((l) => l.invoiceId === row.id),
      order: null,
    }),
  });
  const model = (name: string) => {
    const rows = () => (t[name] ??= []);
    const pick = (where: Row = {}) => rows().filter((r) => matches(r, where, rel) === true);
    const sums = (hit: Row[], keys: Row = {}) =>
      Object.fromEntries(
        Object.keys(keys).map((k) => [k, hit.reduce((s, r) => s + Number(r[k] ?? 0), 0)]),
      );
    const write = (r: Row, data: Row) => {
      for (const [k, v] of Object.entries(data)) {
        if (v === undefined) continue;
        r[k] = v?.increment !== undefined ? roundMoney(Number(r[k]) + v.increment) : v;
      }
      return joined(name, r);
    };
    return {
      findMany: async (q: Row = {}) => {
        const hit = pick(q.where).map((r) => joined(name, r));
        // the one nested filter the bounce reads: `payments: { where: CONFIRMED_PAYMENT }`
        const p = q.include?.payments?.where;
        return p
          ? hit.map((r) => ({ ...r, payments: r.payments.filter((x: Row) => matches(x, p, rel)) }))
          : hit;
      },
      findFirst: async (q: Row) => pick(q.where).map((r) => joined(name, r))[0] ?? null,
      findUnique: async (q: Row) => {
        const r = pick(q.where).map((x) => joined(name, x))[0] ?? null;
        const p = q.include?.payments?.where;
        return r && p ? { ...r, payments: r.payments.filter((x: Row) => matches(x, p, rel)) } : r;
      },
      count: async (q: Row = {}) => pick(q.where).length,
      aggregate: async (q: Row) => ({
        _sum: sums(pick(q.where), q._sum),
        _count: pick(q.where).length,
      }),
      groupBy: async (q: Row) => {
        const hit = pick(q.where);
        return hit.length ? [{ customerId: "c-1", _sum: sums(hit, q._sum) }] : [];
      },
      create: async (q: Row) => {
        const { items, ...data } = q.data;
        const row = { id: `${name}-${rows().length + 1}`, ...data };
        rows().push({ tenantId: "t-1", legacyDocumentId: null, ...row });
        for (const l of items?.create ?? [])
          t.invoiceItem.push({ id: `line-${t.invoiceItem.length + 1}`, invoiceId: row.id, ...l });
        return joined(name, rows().at(-1)!);
      },
      update: async (q: Row) => write(pick(q.where)[0], q.data),
      updateMany: async (q: Row) => {
        const hit = pick(q.where);
        hit.forEach((r) => write(r, q.data));
        return { count: hit.length };
      },
    };
  };
  const models = new Map<string, any>();
  const db: any = new Proxy(
    {
      $executeRaw: async () => 1,
      $queryRaw: async () => [{ tenantId: "t-1", balance: t.advancePayment[0].balance }],
      getTenantId: () => "t-1",
      forTenant: () => db,
      tenantTransaction: async (fn: (tx: any) => unknown) => fn(db),
    } as Row,
    {
      get: (own, key: string) => {
        if (key in own) return own[key];
        if (typeof key !== "string" || key === "then") return undefined;
        if (!models.has(key)) models.set(key, model(key));
        return models.get(key);
      },
    },
  );
  const reserveNext = jest.fn(async () => "INV-2026-0099");
  const deps: any = {
    prisma: db,
    gateway: { emitInvoiceUpdated: jest.fn() },
    commissionEngine: { syncInvoiceCommissionSafe: jest.fn() },
    numbering: { reserveNext },
    svc: {
      /** The one single-payment void, as far as money goes: the row is VOID and a use returns to its advance. */
      voidPaymentInTx: async (_tx: any, _after: any, invoiceId: string, paymentId: string) => {
        const row = t.invoicePayment.find((p) => p.id === paymentId)!;
        row.status = "VOID";
        t.invoice.find((i) => i.id === invoiceId)!.status = "SENT";
        const ap = t.advancePayment.find((x) => x.id === row.advancePaymentId);
        if (ap) ap.balance = roundMoney(ap.balance + row.amount);
      },
    },
  };
  const window = { gte: new Date("2026-01-01"), lte: new Date("2027-12-31") } as any;
  return {
    t,
    db,
    deps,
    reserveNext,
    bounce: () => setCheckStatus(deps, "inv-a", "pay-a", { status: "BOUNCED" } as any, BY) as any,
    void: () => voidPayment(deps, "inv-a", "pay-a", BY, { reason: "STAFF_VOID" }) as any,
    bounceKept: () =>
      new AdvanceBounceController(
        {
          voidPaymentInTx: deps.svc.voidPaymentInTx,
          paymentDeps: () => deps,
        } as any,
        db,
      ).bounce("c-1", "ap-1", BY) as any,
    /** What the customer owes: every live invoice less its paid payments. */
    owes: () =>
      t.invoice.reduce(
        (s, i) =>
          roundMoney(
            s +
              i.total -
              t.invoicePayment
                .filter((p) => p.invoiceId === i.id && p.status === "PAID")
                .reduce((x, p) => x + p.amount, 0),
          ),
        0,
      ),
    /** The three net-sales reads and the buyer's own spend: they must agree. */
    sales: async () => [
      (await fetchAccrualNetSales(db, "t-1", window)).net,
      (await fetchAccrualNetSalesByCustomer(db, "t-1", window)).get("c-1")?.net ?? 0,
      (await fetchAccrualNetSalesByCustomerRows(db, "t-1", window)).get("c-1")?.net ?? 0,
      await buyerSpendTotal(db, "c-1", "UTC"),
    ],
    charges: () => t.invoice.filter((i) => i.id !== "inv-a" && i.id !== "inv-b"),
  };
}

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
