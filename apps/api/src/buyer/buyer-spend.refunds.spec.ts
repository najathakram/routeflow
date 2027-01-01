/**
 * SA-1217: buyer spend (WITH tax) = invoices less credit notes less external refunds, floored at $0.00 in the
 * 30/90-day windows and the monthly rows (owner, 2026-11-22), never in the all-time figure.
 * The fake db APPLIES the `where` it is given, so a wrong predicate shows up as a wrong number.
 */
import {
  ACCRUAL_CREDIT_NOTE_FILTER,
  ACCRUAL_REVENUE_STATUSES,
  EXTERNAL_REFUND_FILTER,
} from "../common/invoiced-sales";
import { buyerAnalyticsSpend, buyerSpendTotal, tenantDayBefore } from "./buyer-spend";

type Row = Record<string, any>;
const NOW = new Date("2026-11-15T18:00:00.000Z");
const ZONE = "America/Chicago";
const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
const at = (iso: string) => new Date(`${iso}T15:00:00.000Z`);

const matches = (row: Row, where: Row): boolean =>
  Object.entries(where).every(([key, cond]) => {
    if (key === "OR") return cond.some((c: Row) => matches(row, c));
    if (key === "NOT") return !matches(row, cond);
    if (key === "invoice") return row.invoice ? matches(row.invoice, cond) : false;
    const v = row[key] === undefined && cond === null ? null : row[key];
    if (cond === null || typeof cond !== "object" || cond instanceof Date) return v === cond;
    return Object.entries(cond as Row).every(([op, arg]) => {
      if (op === "in") return (arg as any[]).includes(v);
      if (op === "notIn") return !(arg as any[]).includes(v);
      if (op === "not") return (v ?? null) !== arg;
      if (op === "startsWith") return v != null && String(v).startsWith(arg as string);
      if (op === "gte") return v >= arg;
      if (op === "lte") return v <= arg;
      if (op === "lt") return v < arg;
      throw new Error(`fake db: unsupported filter ${key}.${op}`);
    });
  });
const model = (rows: Row[], field: string) => {
  const pick = (w: Row = {}) => rows.filter((r) => matches(r, w));
  return {
    findMany: jest.fn(async (a: Row = {}) => pick(a.where)),
    aggregate: jest.fn(async (a: Row = {}) => {
      const hit = pick(a.where);
      return {
        _sum: { [field]: hit.length ? hit.reduce((s, r) => s + Number(r[field]), 0) : null },
      };
    }),
  };
};
const mk = (d: { inv?: Row[]; cn?: Row[]; ret?: Row[] }) => ({
  invoice: model(d.inv ?? [], "total"),
  creditNote: model(d.cn ?? [], "amount"),
  return: model(d.ret ?? [], "refundAmount"),
  order: {
    findMany: jest.fn(async () => []),
    aggregate: jest.fn(async () => ({ _sum: { total: 0 }, _count: 0 })),
  },
});
const inv = (o: Row) => ({ customerId: "c1", status: "PAID", legacyDocumentId: null, ...o });
const cn = (o: Row) => ({ customerId: "c1", status: "ISSUED", ...o });
const ret = (o: Row) => ({
  customerId: "c1",
  refundMethod: "EXTERNAL_REFUND",
  refundAmount: 40,
  ...o,
});
const win = (db: any, days: number) =>
  buyerSpendTotal(db, "c1", ZONE, tenantDayBefore(ZONE, days, NOW), NOW);
const all = (db: any) => buyerSpendTotal(db, "c1", ZONE);

describe("buyerSpendTotal: opening-balance invoices (IF-3c)", () => {
  it("a marked invoice is not spend", async () => {
    const db = mk({
      inv: [
        inv({ total: 100, issueDate: day("2026-11-01") }),
        inv({ total: 900, issueDate: day("2026-11-01"), legacyDocumentId: "CSV:acme-open-1" }),
      ],
    });
    expect(await all(db)).toBe(100);
  });

  it("paid-back credit billed again is not spend; a returned-check fee still is (W-3415)", async () => {
    const db = mk({
      inv: [
        inv({ total: 100, issueDate: day("2026-11-01") }),
        inv({ total: 40, issueDate: day("2026-11-01"), feeForPaymentId: "paid-back:pay-1" }),
        inv({ total: 25, issueDate: day("2026-11-01"), feeForPaymentId: "pay-1" }),
      ],
    });
    expect(await all(db)).toBe(125);
  });
});

describe("buyerSpendTotal: refunds (SA-1217 M1)", () => {
  it("$100 sale, $40 return: $60 as a credit note", async () => {
    const db = mk({
      inv: [inv({ total: 100, issueDate: day("2026-11-01") })],
      cn: [cn({ amount: 40, createdAt: at("2026-11-02") })],
    });
    expect(await all(db)).toBe(60);
  });

  it("$100 sale, $40 return: $60 as cash or card (an EXTERNAL_REFUND return)", async () => {
    const db = mk({
      inv: [inv({ total: 100, issueDate: day("2026-11-01") })],
      ret: [ret({ refundedAt: at("2026-11-02") })],
    });
    expect(await all(db)).toBe(60);
    expect(await win(db, 29)).toBe(60);
  });

  it("a CREDIT_NOTE-method return counts once, through its note", async () => {
    const db = mk({
      inv: [inv({ total: 100, issueDate: day("2026-11-01") })],
      cn: [cn({ amount: 40, createdAt: at("2026-11-02") })],
      ret: [ret({ refundMethod: "CREDIT_NOTE", refundedAt: at("2026-11-02") })],
    });
    expect(await all(db)).toBe(60);
  });

  it("another customer's refund is never counted", async () => {
    const db = mk({
      inv: [inv({ total: 100, issueDate: day("2026-11-01") })],
      ret: [ret({ customerId: "c2", refundedAt: at("2026-11-02") })],
    });
    expect(await all(db)).toBe(100);
  });
});

describe("buyerSpendTotal: windows (SA-1217 LOW-2, M2)", () => {
  it("30 days is today and the 29 before it: day -29 is in, day -30 is out", async () => {
    const db = mk({
      inv: [
        inv({ total: 1, issueDate: day("2026-10-17") }), // 29 days back
        inv({ total: 10, issueDate: day("2026-10-16") }), // 30 days back
      ],
    });
    expect(await win(db, 29)).toBe(1);
    expect(await win(db, 89)).toBe(11);
  });

  // An issueDate stored with a time of day (estimate conversion writes now()) is still on its day: the window is
  // half-open [start of the first day, start of tomorrow), so today 15:00 and the first day at 15:00 are both in.
  it("an invoice at today 15:00 counts in Last 30 and Last 90", async () => {
    const db = mk({ inv: [inv({ total: 25, issueDate: at("2026-11-15") })] });
    expect(await win(db, 29)).toBe(25);
    expect(await win(db, 89)).toBe(25);
  });

  it("the first day of each window counts at 15:00 too; tomorrow 15:00 never does", async () => {
    const db = mk({
      inv: [
        inv({ total: 1, issueDate: at("2026-10-17") }), // first day of Last 30
        inv({ total: 10, issueDate: at("2026-08-18") }), // first day of Last 90
        inv({ total: 100, issueDate: at("2026-11-16") }), // tomorrow
      ],
    });
    expect(await win(db, 29)).toBe(1);
    expect(await win(db, 89)).toBe(11);
  });

  it("90 days is today and the 89 before it", async () => {
    const db = mk({
      inv: [
        inv({ total: 1, issueDate: day("2026-08-18") }), // 89 days back
        inv({ total: 10, issueDate: day("2026-08-17") }), // 90 days back
      ],
    });
    expect(await win(db, 89)).toBe(1);
  });

  it("a refund on the boundary day is in the window; the day before is out", async () => {
    const db = mk({
      inv: [inv({ total: 100, issueDate: day("2026-10-17") })],
      ret: [
        ret({ refundAmount: 5, refundedAt: at("2026-10-17") }),
        ret({ refundAmount: 20, refundedAt: at("2026-10-16") }),
      ],
    });
    expect(await win(db, 29)).toBe(95);
  });

  it("sale 40 days ago, $40 return 10 days ago: 30d $0.00, 90d $60.00, all-time $60.00", async () => {
    const db = mk({
      inv: [inv({ total: 100, issueDate: day("2026-10-06") })],
      ret: [ret({ refundedAt: at("2026-11-05") })],
    });
    expect(await win(db, 29)).toBe(0); // never -40
    expect(await win(db, 89)).toBe(60);
    expect(await all(db)).toBe(60);
  });

  it("all-time stays the exact sum, never floored", async () => {
    const db = mk({
      inv: [inv({ total: 10, issueDate: day("2026-11-01") })],
      ret: [ret({ refundAmount: 25, refundedAt: at("2026-11-02") })],
    });
    expect(await all(db)).toBe(-15);
  });

  it("a future-dated invoice is in all-time only", async () => {
    const db = mk({ inv: [inv({ total: 70, issueDate: day("2026-12-20") })] });
    expect(await win(db, 29)).toBe(0);
    expect(await all(db)).toBe(70);
  });
});

describe("buyerAnalyticsSpend: monthly rows", () => {
  const run = (db: any) => buyerAnalyticsSpend(db, "c1", ZONE, NOW);

  it("a month holding only the return is $0.00, not negative; all-time keeps the true sum", async () => {
    const db = mk({
      inv: [inv({ total: 100, issueDate: day("2026-09-10") })],
      ret: [ret({ refundedAt: at("2026-10-12") })],
    });
    const res = await run(db);
    expect(res.monthlySpend).toEqual([
      { month: "2026-09", spend: 100, orderCount: 0 },
      { month: "2026-10", spend: 0, orderCount: 0 },
    ]);
    expect(res.totalSpend).toBe(60);
  });

  it("a cash refund comes off the month it was refunded in", async () => {
    const db = mk({
      inv: [inv({ total: 100, issueDate: day("2026-10-02") })],
      ret: [ret({ refundedAt: at("2026-10-12") })],
    });
    expect((await run(db)).monthlySpend).toEqual([{ month: "2026-10", spend: 60, orderCount: 0 }]);
  });

  it("never opens a month after this month; the future invoice still counts all-time", async () => {
    const db = mk({
      inv: [
        inv({ total: 10, issueDate: day("2026-11-03") }),
        inv({ total: 70, issueDate: day("2026-12-20") }),
      ],
    });
    const res = await run(db);
    expect(res.monthlySpend.map((m) => m.month)).toEqual(["2026-11"]);
    expect(res.totalSpend).toBe(80);
  });
});

describe("buyer-spend uses the shared revenue predicates (SA-1217 M3)", () => {
  it("the where clauses ARE the shared objects", async () => {
    const db = mk({});
    await all(db);
    expect(db.invoice.aggregate.mock.calls[0]![0]!.where.status).toBe(ACCRUAL_REVENUE_STATUSES);
    expect(db.creditNote.aggregate.mock.calls[0]![0]!.where.status).toBe(
      ACCRUAL_CREDIT_NOTE_FILTER.status,
    );
    expect(db.return.aggregate.mock.calls[0]![0]!.where.refundMethod).toBe(
      EXTERNAL_REFUND_FILTER.refundMethod,
    );
    await buyerAnalyticsSpend(db as any, "c1", "UTC", NOW);
    expect(db.invoice.findMany.mock.calls[0]![0]!.where.status).toBe(ACCRUAL_REVENUE_STATUSES);
    expect(db.creditNote.findMany.mock.calls[0]![0]!.where.status).toBe(
      ACCRUAL_CREDIT_NOTE_FILTER.status,
    );
    expect(db.return.findMany.mock.calls[0]![0]!.where.refundMethod).toBe(
      EXTERNAL_REFUND_FILTER.refundMethod,
    );
  });
});
