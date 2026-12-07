/**
 * #1529 (B87) / SA-517 PR-B: the AR Aging Summary groups invoices by customer. A customer row is
 * marked when any of its invoices carries an overdue deposit (the API's per-row `depositOverdue`,
 * PR-A #2603), and one summary line reports the API's top-level `depositOverdue {count,
 * outstanding}`. Buckets and totals are untouched — the marker never moves an amount.
 */
import * as agingRows from "./ar-aging-rows";
import {
  agingCaption,
  agingColumnLabel,
  agingCustomerRows,
  deliveredLine,
  depositOverdueLine,
} from "./ar-aging-rows";

describe("column labels, caption and delivered line (W-1503 R2w)", () => {
  const money = (n: number) => `$${n.toFixed(2)}`;
  it("labels come from the server's day bounds", () => {
    expect(agingColumnLabel({ key: "current", fromDay: 0, toDay: 0 })).toBe("Current");
    expect(agingColumnLabel({ key: "days1_15", fromDay: 1, toDay: 15 })).toBe("1–15 days");
    expect(agingColumnLabel({ key: "days45plus", fromDay: 46, toDay: null })).toBe("46+ days");
  });
  it("caption and delivered line", () => {
    expect(agingCaption(15)).toBe("Grouped by 15 days. Totals match the dashboard.");
    expect(deliveredLine(50, 2, money)).toBe(
      "Delivered, not yet invoiced: $50.00 on 2 invoices (not in the total)",
    );
    expect(deliveredLine(0, 0, money)).toBeNull();
    expect(deliveredLine(undefined, undefined, money)).toBeNull();
  });
});

const wire = (customerId: string, owed: number, depositOverdue?: boolean) => ({
  customerId,
  businessName: `Acme ${customerId}`,
  buckets: { current: owed - 5, days1_30: 5 },
  owed,
  depositOverdue: depositOverdue ?? false,
});

describe("agingCustomerRows (W-1503 R2w)", () => {
  it("re-keys the server's amounts and sums nothing", () => {
    const grouped = agingCustomerRows([wire("c1", 155), wire("c2", 25)]);
    expect(grouped.c1.buckets).toEqual({ current: 150, days1_30: 5 });
    expect(grouped.c1.owed).toBe(155);
    expect(grouped.c2.owed).toBe(25);
    expect(grouped.c1.name).toBe("Acme c1");
  });

  it("carries the server's deposit-overdue flag (#1529); a missing flag marks nobody", () => {
    const grouped = agingCustomerRows([wire("c1", 100, true), wire("c2", 50)]);
    expect(grouped.c1.depositOverdue).toBe(true);
    expect(grouped.c2.depositOverdue).toBe(false);
  });

  it("an older API without the list (or null) yields no rows", () => {
    expect(agingCustomerRows(undefined)).toEqual({});
    expect(agingCustomerRows(null)).toEqual({});
  });
});

describe("depositOverdueLine (#1529)", () => {
  const fmt = (n: number) => `$${n.toFixed(2)}`;

  it("reads count and outstanding, singular and plural", () => {
    expect(depositOverdueLine({ count: 1, outstanding: 250 }, fmt)).toBe(
      "1 deposit overdue · $250.00 outstanding",
    );
    expect(depositOverdueLine({ count: 3, outstanding: 650.5 }, fmt)).toBe(
      "3 deposits overdue · $650.50 outstanding",
    );
  });

  it("no overdue deposit (or an older response without the field) ⇒ no line", () => {
    expect(depositOverdueLine({ count: 0, outstanding: 0 }, fmt)).toBeNull();
    expect(depositOverdueLine(undefined, fmt)).toBeNull();
  });
});

describe("toCollectLookup: the aging report's To collect column (SA-1026 A-G11)", () => {
  const lookup = (
    agingRows as unknown as {
      toCollectLookup?: (
        l?: { customerId: string; businessName: string; count: number; balance: number }[],
      ) => Record<string, { count: number; balance: number }>;
    }
  ).toCollectLookup;

  it("keys the server's per-customer rows by customer id", () => {
    expect(
      lookup?.([
        { customerId: "c1", businessName: "Acme Co", count: 2, balance: 260.3 },
        { customerId: "c2", businessName: "Beta Co", count: 1, balance: 40 },
      ]),
    ).toEqual({ c1: { count: 2, balance: 260.3 }, c2: { count: 1, balance: 40 } });
  });

  it("an older server (no list) marks nobody", () => {
    expect(lookup?.(undefined)).toEqual({});
  });
});
