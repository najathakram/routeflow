import fc from "fast-check";
import {
  ALLOCATION_ORDER,
  AllocationPlanError,
  MAX_ALLOCATION_ROWS,
  compareForAllocation,
  planAllocation,
  sortForAllocation,
  voidDateOf,
  type AllocationTarget,
} from "./payment-allocation";
import { isWholeCents, roundMoney } from "./pricing";

/**
 * W-1503 A1: one payment planner. Order is issuedAt, createdAt, number, id (epoch ms; code unit, never
 * localeCompare); the plan places pins first, then a greedy waterfall over the rest, all through roundMoney.
 * Each case names the wrong value a broken planner would give, in brackets.
 */

const t = (
  id: string,
  number: string,
  issuedAt: string,
  createdAt: string,
  balance: number,
): AllocationTarget => ({ id, number, issuedAt, createdAt, balance });

// Case 1 fixture: A, B, then C and D sharing a date and a created millisecond.
const A = t("a", "INV-001", "2026-11-01T00:00:00Z", "2026-11-05T00:00:00Z", 100);
const B = t("b", "INV-002", "2026-11-03T00:00:00Z", "2026-11-02T00:00:00Z", 100);
const C = t("c", "INV-100", "2026-11-04T00:00:00Z", "2026-11-04T09:00:00.000Z", 100);
const D = t("d", "INV-100-R1", "2026-11-04T00:00:00Z", "2026-11-04T09:00:00.000Z", 100);

const amounts = (rows: { id: string; amount: number }[]) =>
  Object.fromEntries(rows.map((r) => [r.id, r.amount]));

describe("W-1503 A1 planAllocation: the order", () => {
  it("is issuedAt, createdAt, number, id", () => {
    expect(ALLOCATION_ORDER).toEqual(["issuedAt", "createdAt", "number", "id"]);
    expect(sortForAllocation([D, C, B, A]).map((x) => x.id)).toEqual(["a", "b", "c", "d"]);
  });

  it("$250 pays A, B, then C before D on the number tiebreak [no tiebreak keeps D first: D=50, C=0]", () => {
    const p = planAllocation({ total: 250, targets: [D, C, B, A], fillRest: true });
    expect(amounts(p.rows)).toEqual({ a: 100, b: 100, c: 50 });
    expect(p.rows.map((r) => r.id)).toEqual(["a", "b", "c"]);
  });

  it("$150 pays A in full first because issuedAt leads [createdAt first gives B=100, A=50]", () => {
    const p = planAllocation({ total: 150, targets: [D, C, B, A], fillRest: true });
    expect(amounts(p.rows)).toEqual({ a: 100, b: 50 });
  });

  it("numbers compare by code unit, not locale: INV-8 before inv-7 [localeCompare puts inv-7 first]", () => {
    const lower = t("l", "inv-7", "2026-11-01T00:00:00Z", "2026-11-01T00:00:00Z", 100);
    const upper = t("u", "INV-8", "2026-11-01T00:00:00Z", "2026-11-01T00:00:00Z", 100);
    const p = planAllocation({ total: 100, targets: [lower, upper], fillRest: true });
    expect(amounts(p.rows)).toEqual({ u: 100 });
    expect(compareForAllocation(upper, lower)).toBeLessThan(0);
  });

  it("id breaks a full tie, and Date and ISO string inputs compare the same", () => {
    const x = t("x2", "N", "2026-11-01T00:00:00Z", "2026-11-01T00:00:00Z", 1);
    const y = {
      ...t("x1", "N", "", "", 1),
      issuedAt: new Date("2026-11-01T00:00:00Z"),
      createdAt: new Date("2026-11-01T00:00:00Z"),
    };
    expect(sortForAllocation([x, y]).map((r) => r.id)).toEqual(["x1", "x2"]);
  });
});

describe("W-1503 A1 planAllocation: pins", () => {
  it("a pin plus fill: D=40 then the waterfall A=100, B=100, C=10, excess 0", () => {
    const p = planAllocation({
      total: 250,
      targets: [A, B, C, D],
      pinned: [{ id: "d", amount: 40 }],
      fillRest: true,
    });
    expect(amounts(p.rows)).toEqual({ d: 40, a: 100, b: 100, c: 10 });
    expect(p.allocated).toBe(250);
    expect(p.excess).toBe(0);
  });

  it("a pinned target is never filled again by the waterfall [A gets 40 and then 100: two rows]", () => {
    const p = planAllocation({
      total: 250,
      targets: [A, B, C, D],
      pinned: [{ id: "a", amount: 40 }],
      fillRest: true,
    });
    expect(p.rows.filter((r) => r.id === "a")).toEqual([{ id: "a", amount: 40 }]);
    expect(amounts(p.rows)).toEqual({ a: 40, b: 100, c: 100, d: 10 });
  });

  it("fillRest false places only the pin; the rest is excess [210, not 0]", () => {
    const p = planAllocation({
      total: 250,
      targets: [A, B, C, D],
      pinned: [{ id: "d", amount: 40 }],
      fillRest: false,
    });
    expect(amounts(p.rows)).toEqual({ d: 40 });
    expect(p.excess).toBe(210);
  });

  const code = (fn: () => unknown) => {
    try {
      fn();
    } catch (e) {
      expect(e).toBeInstanceOf(AllocationPlanError);
      return (e as AllocationPlanError).code;
    }
    return "no error";
  };

  it("refuses a pin above its balance [the plan places 120]", () => {
    expect(
      code(() =>
        planAllocation({
          total: 250,
          targets: [A],
          pinned: [{ id: "a", amount: 120 }],
          fillRest: true,
        }),
      ),
    ).toBe("PIN_OVER_BALANCE");
  });

  it("refuses pins summing above the total, an unknown id and a negative pin", () => {
    expect(
      code(() =>
        planAllocation({
          total: 150,
          targets: [A, B],
          pinned: [
            { id: "a", amount: 100 },
            { id: "b", amount: 100 },
          ],
          fillRest: true,
        }),
      ),
    ).toBe("PINS_OVER_TOTAL");
    expect(
      code(() =>
        planAllocation({
          total: 50,
          targets: [A],
          pinned: [{ id: "zzz", amount: 1 }],
          fillRest: true,
        }),
      ),
    ).toBe("PIN_UNKNOWN_TARGET");
    expect(
      code(() =>
        planAllocation({
          total: 50,
          targets: [A],
          pinned: [{ id: "a", amount: -1 }],
          fillRest: true,
        }),
      ),
    ).toBe("PIN_NEGATIVE");
  });
});

describe("W-1503 A1 planAllocation: cap, excess, cents", () => {
  it("caps at 200 rows in order and says so [no cap: 201 rows]", () => {
    expect(MAX_ALLOCATION_ROWS).toBe(200);
    const many = Array.from({ length: 201 }, (_, i) =>
      t(
        `t${String(i).padStart(3, "0")}`,
        `N-${String(i).padStart(3, "0")}`,
        "2026-11-01T00:00:00Z",
        "2026-11-01T00:00:00Z",
        1,
      ),
    );
    const p = planAllocation({ total: 500, targets: [...many].reverse(), fillRest: true });
    expect(p.rows).toHaveLength(200);
    expect(p.rows[0].id).toBe("t000");
    expect(p.rows[199].id).toBe("t199");
    expect(p.truncated).toBe(true);
    expect(p.allocated).toBe(200);
    expect(p.excess).toBe(300);
  });

  it("a total above every balance leaves excess, unlabelled [allocated 500]", () => {
    const p = planAllocation({
      total: 500,
      targets: [
        t("a", "1", "2026-11-01", "2026-11-01", 100),
        t("b", "2", "2026-11-02", "2026-11-02", 200),
      ],
      fillRest: true,
    });
    expect(p.allocated).toBe(300);
    expect(p.excess).toBe(200);
    expect(p.truncated).toBe(false);
  });

  it("cents at the roundMoney boundary: whole cents everywhere, allocated + excess = roundMoney(total)", () => {
    const p = planAllocation({
      total: 100.005,
      targets: [
        t("a", "1", "2026-11-01", "2026-11-01", 33.33),
        t("b", "2", "2026-11-02", "2026-11-02", 33.33),
        t("c", "3", "2026-11-03", "2026-11-03", 33.34),
        t("z", "4", "2026-11-04", "2026-11-04", 0),
        t("n", "5", "2026-11-05", "2026-11-05", -5),
      ],
      fillRest: true,
    });
    expect(amounts(p.rows)).toEqual({ a: 33.33, b: 33.33, c: 33.34 });
    for (const r of p.rows) expect(isWholeCents(r.amount)).toBe(true);
    expect(roundMoney(p.allocated + p.excess)).toBe(roundMoney(100.005));
    expect(p.excess).toBe(0.01);
  });
});

/**
 * Fixture: today's web waterfall, copied from apps/web/lib/api/supplier-payments.ts `waterfallAllocations`
 * (pricing cannot import apps). The planner must give the same amounts so A5, A5b and A5c swap callers
 * with no change in figures.
 */
function legacyWaterfall(
  totalAmount: number,
  targets: { id: string; amountDue: number }[],
): { allocations: { id: string; amount: number }[]; allocated: number; excess: number } {
  let remaining = roundMoney(Math.max(0, totalAmount));
  const allocations: { id: string; amount: number }[] = [];
  for (const tg of targets) {
    if (remaining <= 0) break;
    const due = roundMoney(Math.max(0, tg.amountDue));
    if (due <= 0) continue;
    const apply = roundMoney(Math.min(remaining, due));
    if (apply <= 0) continue;
    allocations.push({ id: tg.id, amount: apply });
    remaining = roundMoney(remaining - apply);
  }
  const allocated = roundMoney(allocations.reduce((s, a) => s + a.amount, 0));
  return {
    allocations,
    allocated,
    excess: roundMoney(Math.max(0, roundMoney(totalAmount) - allocated)),
  };
}

describe("W-1503 A1 planAllocation: matches today's waterfall", () => {
  const CASES: Array<[string, number, number[]]> = [
    ["empty", 50, []],
    ["exact", 300, [100, 200]],
    ["short", 150, [100, 200]],
    ["over", 400, [100, 200]],
    ["zero balances", 60, [0, 30, 0, 30]],
    ["0.01 steps", 0.03, [0.01, 0.01, 0.01, 0.01]],
    ["zero total", 0, [10, 20]],
    ["negative balance", 25, [-10, 20, 10]],
    ["cents tail", 10.1, [3.33, 3.33, 3.34, 5]],
    ["one cent short", 99.99, [50, 50]],
    ["large", 12345.67, [5000, 5000, 5000]],
    ["many small", 1, [0.3, 0.3, 0.3, 0.3]],
  ];
  it.each(CASES)("%s", (_name, total, balances) => {
    const targets = balances.map((b, i) =>
      t(
        `i${i}`,
        `N-${String(i).padStart(2, "0")}`,
        `2026-11-${String(i + 1).padStart(2, "0")}T00:00:00Z`,
        "2026-11-01T00:00:00Z",
        b,
      ),
    );
    const legacy = legacyWaterfall(
      total,
      targets.map((x) => ({ id: x.id, amountDue: x.balance })),
    );
    const plan = planAllocation({ total, targets, fillRest: true });
    expect(plan.rows).toEqual(legacy.allocations);
    expect(plan.allocated).toBe(legacy.allocated);
    expect(plan.excess).toBe(legacy.excess);
  });
});

describe("W-1503 A1 planAllocation: properties (fast-check)", () => {
  const target = fc.record({
    id: fc.uuid(),
    number: fc.string({ maxLength: 6 }),
    day: fc.integer({ min: 1, max: 28 }),
    minute: fc.integer({ min: 0, max: 1439 }),
    cents: fc.integer({ min: -500, max: 50_000 }),
  });
  const toTarget = (r: {
    id: string;
    number: string;
    day: number;
    minute: number;
    cents: number;
  }) =>
    t(
      r.id,
      r.number,
      `2026-11-${String(r.day).padStart(2, "0")}T00:00:00Z`,
      new Date(Date.UTC(2026, 10, 1, 0, r.minute)).toISOString(),
      r.cents / 100,
    );

  it("whole cents, no row above its balance, allocated + excess = total, and input order never matters", () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(target, { selector: (r) => r.id, maxLength: 30 }),
        fc.integer({ min: 0, max: 2_000_000 }),
        (raw, totalCents) => {
          const targets = raw.map(toTarget);
          const total = totalCents / 100;
          const p = planAllocation({ total, targets, fillRest: true });
          const byId = new Map(targets.map((x) => [x.id, x]));
          for (const r of p.rows) {
            expect(isWholeCents(r.amount)).toBe(true);
            expect(r.amount).toBeGreaterThan(0);
            expect(r.amount).toBeLessThanOrEqual(roundMoney(byId.get(r.id)!.balance));
          }
          expect(new Set(p.rows.map((r) => r.id)).size).toBe(p.rows.length);
          expect(roundMoney(p.allocated + p.excess)).toBe(roundMoney(total));
          expect(p.allocated).toBe(roundMoney(p.rows.reduce((s, r) => s + r.amount, 0)));
          const shuffled = planAllocation({
            total,
            targets: [...targets].reverse(),
            fillRest: true,
          });
          expect(shuffled).toEqual(p);
        },
      ),
      { numRuns: 300 },
    );
  });

  it("greedy: every target sorted before the last paid one is paid in full", () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(target, { selector: (r) => r.id, maxLength: 20 }),
        fc.integer({ min: 0, max: 500_000 }),
        (raw, totalCents) => {
          const targets = raw.map(toTarget);
          const p = planAllocation({ total: totalCents / 100, targets, fillRest: true });
          if (!p.rows.length) return;
          const paid = new Map(p.rows.map((r) => [r.id, r.amount]));
          const sorted = sortForAllocation(targets).filter((x) => roundMoney(x.balance) > 0);
          const lastIdx = sorted.findIndex((x) => x.id === p.rows[p.rows.length - 1].id);
          for (const x of sorted.slice(0, lastIdx))
            expect(paid.get(x.id)).toBe(roundMoney(x.balance));
        },
      ),
      { numRuns: 300 },
    );
  });
});

describe("W-1503 A1 targets carry stored figures only", () => {
  it("an AllocationTarget has no line items, so a boxed line can never be re-derived here", () => {
    const bad: AllocationTarget = {
      id: "x",
      number: "N",
      issuedAt: "2026-11-01",
      createdAt: "2026-11-01",
      balance: 1,
      // @ts-expect-error -- `items` is not a field: the planner reads the stored balance only
      items: [],
    };
    expect(bad.balance).toBe(1);
  });
});

describe("W-1503 A1 voidDateOf", () => {
  it("is voidedAt, else bouncedAt, else null [never createdAt]", () => {
    const v = new Date("2026-11-20T00:00:00Z");
    const b = new Date("2026-11-21T00:00:00Z");
    expect(voidDateOf({ voidedAt: v, bouncedAt: b })).toEqual(v);
    expect(voidDateOf({ bouncedAt: b })).toEqual(b);
    expect(voidDateOf({ voidedAt: null, bouncedAt: null })).toBeNull();
    // a real payment row also carries createdAt/updatedAt: they never date a void
    const live = {
      voidedAt: null,
      bouncedAt: null,
      createdAt: "2026-11-01T00:00:00Z",
      updatedAt: "2026-11-02T00:00:00Z",
    };
    expect(voidDateOf(live)).toBeNull();
    expect(voidDateOf({ voidedAt: "2026-11-20T00:00:00Z" })).toEqual(v);
  });
});
