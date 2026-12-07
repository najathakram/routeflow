import { AGING_BUCKET_VALUES, RECEIVABLE_KIND_VALUES } from "@routeflow/types";
import {
  AGING_BUCKETS,
  AGING_INTERVAL_DAYS,
  RECEIVABLE_KINDS,
  agingBucketOf,
  agingBucketRanges,
  summarizeReceivables,
  sumMoney,
  type ReceivableMoneyRow,
} from "./receivables";

// SA-1551 (row 38) R1: the pure half of the one receivables reader. Dummy figures; the customers are acme placeholders.

describe("the shared contract", () => {
  it("pricing's buckets and kinds are the types package's, in order", () => {
    expect([...AGING_BUCKETS]).toEqual([...AGING_BUCKET_VALUES]);
    expect([...RECEIVABLE_KINDS]).toEqual([...RECEIVABLE_KIND_VALUES]);
    expect(AGING_INTERVAL_DAYS).toBe(30);
  });
});

describe("agingBucketOf (section 2)", () => {
  it.each([
    [null, "current"],
    [0, "current"],
    [1, "b1"],
    [30, "b1"],
    [31, "b2"],
    [40, "b2"], // T2: 40 days late is 31-60 (the dashboard's 31-45 ladder retires)
    [60, "b2"],
    [61, "b3"],
    [90, "b3"],
    [91, "b4"],
    [400, "b4"],
  ] as const)("%s days late on the 30-day ladder is %s", (days, bucket) => {
    expect(agingBucketOf(days)).toBe(bucket);
  });

  it("another interval moves the edges to N, 2N and 3N", () => {
    expect([15, 16, 30, 31, 45, 46].map((d) => agingBucketOf(d, 15))).toEqual([
      "b1",
      "b2",
      "b2",
      "b3",
      "b3",
      "b4",
    ]);
  });

  it("refuses an interval that is not a whole number of days", () => {
    expect(() => agingBucketOf(5, 0)).toThrow(/at least 1/);
    expect(() => agingBucketOf(5, 7.5)).toThrow(/whole number/);
  });
});

const owed = (customerId: string, balance: number, bucket: ReceivableMoneyRow["bucket"]) =>
  ({ customerId, kind: "OWED", balance, bucket }) as const;

describe("summarizeReceivables (sections 3 and 4)", () => {
  it("T7: sums in cents, per customer, so 0.10 + 0.20 + 0.30 is exactly 0.60", () => {
    const s = summarizeReceivables([
      owed("acme-1", 0.1, "current"),
      owed("acme-1", 0.2, "b1"),
      owed("acme-1", 0.3, "b4"),
    ]);
    expect(0.1 + 0.2 + 0.3).not.toBe(0.6); // the float sum a client would show
    expect(s.byCustomer["acme-1"]).toEqual({
      owed: 0.6,
      overdue: 0.5,
      deliveredNotInvoiced: 0,
      openBalance: 0.6,
    });
    expect(s.owed).toBe(0.6);
    expect(s.byBucket).toEqual({ current: 0.1, b1: 0.2, b2: 0, b3: 0, b4: 0.3 });
  });

  it("T1: a delivered, not invoiced balance is its own figure: never owed, never aged, never overdue", () => {
    const s = summarizeReceivables([
      owed("acme-1", 100, "b2"),
      { customerId: "acme-1", kind: "DELIVERED_NOT_INVOICED", balance: 50, bucket: "b4" },
    ]);
    expect(s.owed).toBe(100);
    expect(s.overdue).toBe(100);
    expect(s.deliveredNotInvoiced).toBe(50);
    expect(s.openBalance).toBe(150); // "Open balance = Owed + Delivered, not invoiced"
    expect(s.byBucket).toEqual({ current: 0, b1: 0, b2: 100, b3: 0, b4: 0 });
    expect(s.byCustomer["acme-1"].openBalance).toBe(150);
    expect(s.over30).toBe(100); // W-1492: more than 30 days late, never counting the delivered line
  });

  it("W-1492: over30 is every bucket past the first, summed in cents", () => {
    const s = summarizeReceivables([
      owed("acme-1", 0.1, "current"),
      owed("acme-1", 0.2, "b1"),
      owed("acme-1", 0.1, "b2"),
      owed("acme-1", 0.2, "b3"),
    ]);
    expect(s.overdue).toBe(0.5);
    expect(s.over30).toBe(0.3);
    expect(summarizeReceivables([]).over30).toBe(0);
  });

  it("T14: other drafts are counted and totalled, and summed into nothing else", () => {
    const s = summarizeReceivables([
      { customerId: "acme-1", kind: "OTHER_DRAFT", balance: 12.5, bucket: null },
      { customerId: "acme-2", kind: "OTHER_DRAFT", balance: 7.25, bucket: null },
    ]);
    expect(s.otherDrafts).toEqual({ count: 2, total: 19.75 });
    expect(s.owed).toBe(0);
    expect(s.deliveredNotInvoiced).toBe(0);
    expect(s.openBalance).toBe(0);
    expect(s.byCustomer).toEqual({});
  });

  it("T10: a zero or negative balance never lowers another invoice", () => {
    const s = summarizeReceivables([owed("acme-1", -10, "current"), owed("acme-1", 30, "current")]);
    expect(s.owed).toBe(30);
    expect(s.byCustomer["acme-1"].owed).toBe(30);
  });

  it("an owed row with no bucket ages as current; an unknown bucket or kind throws", () => {
    expect(summarizeReceivables([owed("acme-1", 5, null)]).byBucket.current).toBe(5);
    expect(() => summarizeReceivables([owed("acme-1", 5, "b9" as never)])).toThrow(/bucket/);
    expect(() =>
      summarizeReceivables([{ customerId: "a", kind: "PAID" as never, balance: 5, bucket: null }]),
    ).toThrow(/kind/);
  });

  it("an empty set is all zeros, every bucket present", () => {
    expect(summarizeReceivables([])).toEqual({
      owed: 0,
      overdue: 0,
      over30: 0,
      deliveredNotInvoiced: 0,
      openBalance: 0,
      otherDrafts: { count: 0, total: 0 },
      byBucket: { current: 0, b1: 0, b2: 0, b3: 0, b4: 0 },
      byCustomer: {},
      byCustomerBucket: {},
    });
  });

  it.each([15, 30, 60])(
    "W-1503 R2w: agingBucketRanges and agingBucketOf agree at interval %i (every edge day)",
    (n) => {
      const ranges = agingBucketRanges(n);
      expect(ranges.map((r) => r.bucket)).toEqual([...AGING_BUCKETS]);
      for (const r of ranges) {
        expect(agingBucketOf(r.fromDay, n)).toBe(r.bucket);
        if (r.toDay !== null) expect(agingBucketOf(r.toDay, n)).toBe(r.bucket);
        else expect(agingBucketOf(r.fromDay + 400, n)).toBe(r.bucket);
      }
      expect(agingBucketOf(null, n)).toBe("current");
    },
  );

  it("W-1503 R2w: sumMoney adds in integer cents, empty is 0", () => {
    expect(sumMoney([0.1, 0.2])).toBe(0.3);
    expect(sumMoney([])).toBe(0);
    expect(sumMoney([10.005, 5])).toBe(15.01);
  });

  it("W-1503 R2w: byCustomerBucket sums each customer's owed per bucket in cents, never delivered or drafts", () => {
    const s = summarizeReceivables([
      owed("acme-1", 0.1, "current"),
      owed("acme-1", 0.2, "current"),
      owed("acme-1", 5, "b2"),
      owed("acme-2", 7.25, "b1"),
      { customerId: "acme-2", kind: "DELIVERED_NOT_INVOICED", balance: 9, bucket: null },
    ]);
    expect(s.byCustomerBucket).toEqual({
      "acme-1": { current: 0.3, b2: 5 },
      "acme-2": { b1: 7.25 },
    });
    expect(s.byCustomerBucket["acme-1"].current).toBe(0.3);
  });
});
