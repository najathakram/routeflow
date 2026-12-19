import fc from "fast-check";
import {
  ALLOCATION_ORDER,
  MAX_ALLOCATION_ROWS,
  billAllocationTarget,
  compareForAllocation,
  invoiceAllocationTarget,
  planAllocation,
  planAllocationForSources,
  sortForAllocation,
  voidDateOf,
  type AllocationPlan,
  type AllocationPlanOk,
  type AllocationTarget,
} from "./payment-allocation";
import { isWholeCents, roundMoney } from "./pricing";

/**
 * W-1503 A1: one payment planner. Order is issuedAt (createdAt when there is none), createdAt, number, id (epoch
 * ms; code unit, never localeCompare); the plan places pins first, then a greedy waterfall over the rest, all
 * through roundMoney. A plan a person could ask for but that cannot be made is RETURNED as a refusal
 * (`{ ok: false, code, pinId? }`, SA-1320 §2); only a programmer error throws, as a RangeError.
 * Each case names the wrong value a broken planner would give, in brackets.
 */

const t = (
  id: string,
  number: string,
  issuedAt: string | null,
  createdAt: string,
  balance: number,
): AllocationTarget => ({ id, number, issuedAt, createdAt, balance });

/** The plan, or a failed test naming the refusal. */
const ok = (p: AllocationPlan): AllocationPlanOk => {
  if (!p.ok) throw new Error(`expected a plan, got the refusal ${p.code} (${p.pinId ?? "-"})`);
  return p;
};
/** The refusal code, or "planned" when the planner placed money. */
const refusal = (p: AllocationPlan): string => (p.ok ? "planned" : p.code);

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
    const p = ok(planAllocation({ total: 250, targets: [D, C, B, A], fillRest: true }));
    expect(amounts(p.rows)).toEqual({ a: 100, b: 100, c: 50 });
    expect(p.rows.map((r) => r.id)).toEqual(["a", "b", "c"]);
  });

  it("$150 pays A in full first because issuedAt leads [createdAt first gives B=100, A=50]", () => {
    const p = ok(planAllocation({ total: 150, targets: [D, C, B, A], fillRest: true }));
    expect(amounts(p.rows)).toEqual({ a: 100, b: 50 });
  });

  it("R-568: on one issue date, INV-999 created 09:00 pays before INV-1000 created 10:00 [a flipped or missing createdAt tiebreak pays INV-1000 first on the number]", () => {
    const later = t("k", "INV-1000", "2026-11-04T00:00:00Z", "2026-11-04T10:00:00.000Z", 50);
    const earlier = t("j", "INV-999", "2026-11-04T00:00:00Z", "2026-11-04T09:00:00.000Z", 50);
    expect(sortForAllocation([later, earlier]).map((x) => x.number)).toEqual([
      "INV-999",
      "INV-1000",
    ]);
    const p = ok(planAllocation({ total: 50, targets: [later, earlier], fillRest: true }));
    expect(amounts(p.rows)).toEqual({ j: 50 });
  });

  it("numbers compare by code unit, not locale: INV-8 before inv-7 [localeCompare puts inv-7 first]", () => {
    const lower = t("l", "inv-7", "2026-11-01T00:00:00Z", "2026-11-01T00:00:00Z", 100);
    const upper = t("u", "INV-8", "2026-11-01T00:00:00Z", "2026-11-01T00:00:00Z", 100);
    const p = ok(planAllocation({ total: 100, targets: [lower, upper], fillRest: true }));
    expect(amounts(p.rows)).toEqual({ u: 100 });
    expect(compareForAllocation(upper, lower)).toBeLessThan(0);
  });

  it("id breaks a full tie, and Date and ISO string inputs compare the same", () => {
    const x = t("x2", "N", "2026-11-01T00:00:00Z", "2026-11-01T00:00:00Z", 1);
    const y: AllocationTarget = {
      id: "x1",
      number: "N",
      issuedAt: new Date("2026-11-01T00:00:00Z"),
      createdAt: new Date("2026-11-01T00:00:00Z"),
      balance: 1,
    };
    expect(sortForAllocation([x, y]).map((r) => r.id)).toEqual(["x1", "x2"]);
  });

  it("an undated target sorts by its createdAt, never first [epoch 0: U is paid before A]", () => {
    // U was created Nov 10, so it comes after A (issued Nov 1) and B (issued Nov 3).
    const U = t("u", "INV-050", null, "2026-11-10T00:00:00Z", 100);
    expect(sortForAllocation([U, B, A]).map((x) => x.id)).toEqual(["a", "b", "u"]);
    const p = ok(planAllocation({ total: 150, targets: [U, B, A], fillRest: true }));
    expect(amounts(p.rows)).toEqual({ a: 100, b: 50 });
  });

  it("an undated target's fallback date is compared as its issue date [createdAt-only puts B first]", () => {
    // U's fallback is Nov 2; B is issued Nov 3 but created Nov 2 too. On the date, U comes first; a planner that
    // skipped the date for U would tie them on createdAt and put B first on the number.
    const U = t("u", "ZZZ", null, "2026-11-02T00:00:00Z", 100);
    expect(sortForAllocation([B, U]).map((x) => x.id)).toEqual(["u", "b"]);
  });
});

describe("W-1503 A1 planAllocation: pins", () => {
  it("a pin plus fill: D=40 then the waterfall A=100, B=100, C=10, excess 0", () => {
    const p = ok(
      planAllocation({
        total: 250,
        targets: [A, B, C, D],
        pinned: [{ id: "d", amount: 40 }],
        fillRest: true,
      }),
    );
    expect(amounts(p.rows)).toEqual({ d: 40, a: 100, b: 100, c: 10 });
    expect(p.allocated).toBe(250);
    expect(p.excess).toBe(0);
  });

  it("a pinned target is never filled again by the waterfall [A gets 40 and then 100: two rows]", () => {
    const p = ok(
      planAllocation({
        total: 250,
        targets: [A, B, C, D],
        pinned: [{ id: "a", amount: 40 }],
        fillRest: true,
      }),
    );
    expect(p.rows.filter((r) => r.id === "a")).toEqual([{ id: "a", amount: 40 }]);
    expect(amounts(p.rows)).toEqual({ a: 40, b: 100, c: 100, d: 10 });
  });

  it("fillRest false places only the pin; the rest is excess [210, not 0]", () => {
    const p = ok(
      planAllocation({
        total: 250,
        targets: [A, B, C, D],
        pinned: [{ id: "d", amount: 40 }],
        fillRest: false,
      }),
    );
    expect(amounts(p.rows)).toEqual({ d: 40 });
    expect(p.excess).toBe(210);
  });

  it("a pin above its balance is refused, returned not thrown [the plan places 120]", () => {
    const p = planAllocation({
      total: 250,
      targets: [A],
      pinned: [{ id: "a", amount: 120 }],
      fillRest: true,
    });
    expect(p).toEqual({ ok: false, code: "PIN_OVER_BALANCE", pinId: "a" });
  });

  it("pins summing above the total, an unknown id and a negative pin are refused with their pin", () => {
    expect(
      planAllocation({
        total: 150,
        targets: [A, B],
        pinned: [
          { id: "a", amount: 100 },
          { id: "b", amount: 100 },
        ],
        fillRest: true,
      }),
    ).toEqual({ ok: false, code: "PINS_OVER_TOTAL", pinId: "b" });
    expect(
      planAllocation({
        total: 50,
        targets: [A],
        pinned: [{ id: "zzz", amount: 1 }],
        fillRest: true,
      }),
    ).toEqual({ ok: false, code: "PIN_UNKNOWN_TARGET", pinId: "zzz" });
    expect(
      planAllocation({
        total: 50,
        targets: [A],
        pinned: [{ id: "a", amount: -1 }],
        fillRest: true,
      }),
    ).toEqual({ ok: false, code: "PIN_NEGATIVE", pinId: "a" });
  });

  it("R-478 HIGH: two pins on one invoice are refused [each passes alone: 120 lands on a balance of 100]", () => {
    const p = planAllocation({
      total: 200,
      targets: [A],
      pinned: [
        { id: "a", amount: 60 },
        { id: "a", amount: 60 },
      ],
      fillRest: false,
    });
    expect(p).toEqual({ ok: false, code: "PIN_DUPLICATE", pinId: "a" });
  });

  it("R-478 HIGH: a target listed twice is refused [the waterfall fills it twice: two rows of 100 on a]", () => {
    const p = planAllocation({ total: 200, targets: [A, A], fillRest: true });
    expect(refusal(p)).toBe("TARGET_DUPLICATE");
  });

  it("a pin on a real target past the 200 cap is TARGET_CAP [PIN_UNKNOWN_TARGET hides that it exists]", () => {
    const many = Array.from({ length: 201 }, (_, i) =>
      t(
        `t${String(i).padStart(3, "0")}`,
        `N-${String(i).padStart(3, "0")}`,
        "2026-11-01",
        "2026-11-01",
        1,
      ),
    );
    expect(
      planAllocation({
        total: 5,
        targets: many,
        pinned: [{ id: "t200", amount: 1 }],
        fillRest: false,
      }),
    ).toEqual({ ok: false, code: "TARGET_CAP", pinId: "t200" });
    expect(
      planAllocation({
        total: 5,
        targets: many,
        pinned: [{ id: "nope", amount: 1 }],
        fillRest: false,
      }),
    ).toEqual({ ok: false, code: "PIN_UNKNOWN_TARGET", pinId: "nope" });
  });

  it("a zero pin on a credit target is a no-op [PIN_OVER_BALANCE: 0 is above -5]", () => {
    const credit = t("cr", "CR-1", "2026-11-01", "2026-11-01", -5);
    const p = ok(
      planAllocation({
        total: 100,
        targets: [credit, B],
        pinned: [{ id: "cr", amount: 0 }],
        fillRest: true,
      }),
    );
    expect(amounts(p.rows)).toEqual({ b: 100 });
    expect(p.excess).toBe(0);
  });
});

describe("W-1503 A1 planAllocation: programmer errors throw RangeError (SA-1320 §2)", () => {
  it.each<[string, () => unknown]>([
    ["a non-finite total", () => planAllocation({ total: NaN, targets: [A], fillRest: true })],
    ["an infinite total", () => planAllocation({ total: Infinity, targets: [A], fillRest: true })],
    [
      "a negative total [clamped to 0 today]",
      () => planAllocation({ total: -1, targets: [A], fillRest: true }),
    ],
    [
      "a non-finite balance",
      () => planAllocation({ total: 1, targets: [{ ...A, balance: NaN }], fillRest: true }),
    ],
    [
      "a non-finite pin",
      () =>
        planAllocation({
          total: 1,
          targets: [A],
          pinned: [{ id: "a", amount: NaN }],
          fillRest: true,
        }),
    ],
    [
      "an issue date that does not parse [epoch 0: sorts first]",
      () =>
        planAllocation({ total: 1, targets: [{ ...A, issuedAt: "not a date" }], fillRest: true }),
    ],
    [
      "a created date that does not parse",
      () => planAllocation({ total: 1, targets: [{ ...A, createdAt: "" }], fillRest: true }),
    ],
  ])("%s", (_name, fn) => {
    expect(fn).toThrow(RangeError);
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
    const p = ok(planAllocation({ total: 500, targets: [...many].reverse(), fillRest: true }));
    expect(p.rows).toHaveLength(200);
    expect(p.rows[0].id).toBe("t000");
    expect(p.rows[199].id).toBe("t199");
    expect(p.truncated).toBe(true);
    expect(p.allocated).toBe(200);
    expect(p.excess).toBe(300);
  });

  it("a total above every balance leaves excess, unlabelled [allocated 500]", () => {
    const p = ok(
      planAllocation({
        total: 500,
        targets: [
          t("a", "1", "2026-11-01", "2026-11-01", 100),
          t("b", "2", "2026-11-02", "2026-11-02", 200),
        ],
        fillRest: true,
      }),
    );
    expect(p.allocated).toBe(300);
    expect(p.excess).toBe(200);
    expect(p.truncated).toBe(false);
  });

  it("R-568: 0.1 + 0.2 places 0.30 through roundMoney and does not throw [unrounded: 0.30000000000000004 fails the whole-cents check]", () => {
    const total = 0.1 + 0.2;
    const one = [t("a", "1", "2026-11-01", "2026-11-01", 1)];
    const filled = ok(planAllocation({ total, targets: one, fillRest: true }));
    expect(filled.rows).toEqual([{ id: "a", amount: 0.3 }]);
    expect(filled.allocated).toBe(0.3);
    const pinned = ok(
      planAllocation({
        total: 1,
        targets: one,
        pinned: [{ id: "a", amount: total }],
        fillRest: false,
      }),
    );
    expect(pinned.rows).toEqual([{ id: "a", amount: 0.3 }]);
    expect(pinned.excess).toBe(0.7);
  });

  it("cents at the roundMoney boundary: whole cents everywhere, allocated + excess = roundMoney(total)", () => {
    const p = ok(
      planAllocation({
        total: 100.005,
        targets: [
          t("a", "1", "2026-11-01", "2026-11-01", 33.33),
          t("b", "2", "2026-11-02", "2026-11-02", 33.33),
          t("c", "3", "2026-11-03", "2026-11-03", 33.34),
          t("z", "4", "2026-11-04", "2026-11-04", 0),
          t("n", "5", "2026-11-05", "2026-11-05", -5),
        ],
        fillRest: true,
      }),
    );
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
    const plan = ok(planAllocation({ total, targets, fillRest: true }));
    expect(plan.rows).toEqual(legacy.allocations);
    expect(plan.allocated).toBe(legacy.allocated);
    expect(plan.excess).toBe(legacy.excess);
  });
});

describe("W-1503 A1 planAllocation: properties (fast-check)", () => {
  // Ids from a small set, so repeated targets and repeated pins come up often.
  const IDS = ["a", "b", "c", "d", "e", "f", "g", "h"];
  const target = fc.record({
    id: fc.constantFrom(...IDS),
    number: fc.string({ maxLength: 6 }),
    dated: fc.boolean(),
    day: fc.integer({ min: 1, max: 28 }),
    minute: fc.integer({ min: 0, max: 1439 }),
    cents: fc.integer({ min: -500, max: 50_000 }),
  });
  const toTarget = (r: {
    id: string;
    number: string;
    dated: boolean;
    day: number;
    minute: number;
    cents: number;
  }) =>
    t(
      r.id,
      r.number,
      r.dated ? `2026-11-${String(r.day).padStart(2, "0")}T00:00:00Z` : null,
      new Date(Date.UTC(2026, 10, 1, 0, r.minute)).toISOString(),
      r.cents / 100,
    );
  const pin = fc.record({
    id: fc.constantFrom(...IDS, "zz"),
    cents: fc.integer({ min: 0, max: 50_000 }),
  });

  it("the rows on each target never sum above its balance; whole cents; allocated + excess = total; order-free", () => {
    fc.assert(
      fc.property(
        fc.array(target, { maxLength: 12 }),
        fc.array(pin, { maxLength: 4 }),
        fc.integer({ min: 0, max: 2_000_000 }),
        fc.boolean(),
        (raw, rawPins, totalCents, fillRest) => {
          const targets = raw.map(toTarget);
          const pinned = rawPins.map((p) => ({ id: p.id, amount: p.cents / 100 }));
          const total = totalCents / 100;
          const p = planAllocation({ total, targets, pinned, fillRest });
          const ids = targets.map((x) => x.id);
          const pinIds = pinned.map((x) => x.id);
          if (new Set(ids).size !== ids.length) {
            expect(refusal(p)).toBe("TARGET_DUPLICATE");
            return;
          }
          if (new Set(pinIds).size !== pinIds.length) {
            expect(refusal(p)).toBe("PIN_DUPLICATE");
            return;
          }
          if (!p.ok) return;
          const byId = new Map(targets.map((x) => [x.id, x]));
          const sums = new Map<string, number>();
          for (const r of p.rows) {
            expect(isWholeCents(r.amount)).toBe(true);
            expect(r.amount).toBeGreaterThan(0);
            sums.set(r.id, roundMoney((sums.get(r.id) ?? 0) + r.amount));
          }
          for (const [id, sum] of sums) {
            expect(sum).toBeLessThanOrEqual(roundMoney(byId.get(id)!.balance));
          }
          expect(roundMoney(p.allocated + p.excess)).toBe(roundMoney(total));
          expect(p.allocated).toBe(roundMoney(p.rows.reduce((s, r) => s + r.amount, 0)));
          const shuffled = planAllocation({
            total,
            targets: [...targets].reverse(),
            pinned,
            fillRest,
          });
          expect(shuffled).toEqual(p);
        },
      ),
      { numRuns: 500 },
    );
  });

  it("greedy: every target sorted before the last paid one is paid in full", () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(target, { selector: (r) => r.id, maxLength: 8 }),
        fc.integer({ min: 0, max: 500_000 }),
        (raw, totalCents) => {
          const targets = raw.map(toTarget);
          const p = ok(planAllocation({ total: totalCents / 100, targets, fillRest: true }));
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

describe("W-1503 A1 adapters: one per document (SA-1320 §1)", () => {
  it("an invoice maps issueDate, invoiceNumber and its stored balanceDue", () => {
    expect(
      invoiceAllocationTarget({
        id: "inv1",
        invoiceNumber: "INV-7",
        issueDate: "2026-11-03T00:00:00Z",
        createdAt: "2026-11-09T00:00:00Z",
        balanceDue: 42.5,
      }),
    ).toEqual({
      id: "inv1",
      number: "INV-7",
      issuedAt: "2026-11-03T00:00:00Z",
      createdAt: "2026-11-09T00:00:00Z",
      balance: 42.5,
    });
  });

  it("a bill maps billDate, billNumber and its stored balance, passing a null billDate through", () => {
    const row = {
      id: "b1",
      billNumber: "SUP-9",
      billDate: null,
      createdAt: "2026-11-09T00:00:00Z",
      balance: 10,
    };
    expect(billAllocationTarget(row)).toEqual({
      id: "b1",
      number: "SUP-9",
      issuedAt: null,
      createdAt: "2026-11-09T00:00:00Z",
      balance: 10,
    });
    expect(billAllocationTarget({ ...row, billDate: "2026-11-02T00:00:00Z" }).issuedAt).toBe(
      "2026-11-02T00:00:00Z",
    );
  });

  it("a bill with no billDate sorts by its createdAt through the adapter [epoch 0: it is paid first]", () => {
    const dated = billAllocationTarget({
      id: "old",
      billNumber: "SUP-1",
      billDate: "2026-11-01T00:00:00Z",
      createdAt: "2026-11-01T00:00:00Z",
      balance: 100,
    });
    const undated = billAllocationTarget({
      id: "new",
      billNumber: "SUP-2",
      billDate: null,
      createdAt: "2026-11-20T00:00:00Z",
      balance: 100,
    });
    const p = ok(planAllocation({ total: 100, targets: [undated, dated], fillRest: true }));
    expect(amounts(p.rows)).toEqual({ old: 100 });
  });
});

describe("W-1503 A1 voidDateOf", () => {
  it("R-599 NIT: a present date that does not parse throws a RangeError [an Invalid Date would read as no void]", () => {
    expect(() => voidDateOf({ voidedAt: "not a date" })).toThrow(RangeError);
    expect(() => voidDateOf({ bouncedAt: new Date("nope") })).toThrow(RangeError);
  });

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

describe("W-2139 planAllocation: firstId (a focus is a server first invoice)", () => {
  const FA = t("a", "INV-A", "2026-11-01T00:00:00Z", "2026-11-01T00:00:00Z", 100);
  const FB = t("b", "INV-B", "2026-11-02T00:00:00Z", "2026-11-02T00:00:00Z", 200);
  const FC = t("c", "INV-C", "2026-11-03T00:00:00Z", "2026-11-03T00:00:00Z", 50);

  it("firstId pays that target first, the rest oldest first [firstId ignored: A100/B150]", () => {
    const p = ok(
      planAllocation({ total: 250, targets: [FA, FB, FC], firstId: "b", fillRest: true }),
    );
    expect(p.rows).toEqual([
      { id: "b", amount: 200 },
      { id: "a", amount: 50 },
    ]);
    expect(p.excess).toBe(0);
  });

  it("a total below the first target's balance goes only to it [firstId ignored: A50]", () => {
    const p = ok(
      planAllocation({ total: 50, targets: [FA, FB, FC], firstId: "b", fillRest: true }),
    );
    expect(p.rows).toEqual([{ id: "b", amount: 50 }]);
  });

  it("firstId already pinned: the hand pin wins; firstId not a target: plain plan, never PIN_UNKNOWN_TARGET", () => {
    const pinned = ok(
      planAllocation({
        total: 250,
        targets: [FA, FB, FC],
        pinned: [{ id: "b", amount: 30 }],
        firstId: "b",
        fillRest: true,
      }),
    );
    expect(amounts(pinned.rows)).toEqual({ b: 30, a: 100, c: 50 });
    const stray = ok(
      planAllocation({ total: 250, targets: [FA, FB, FC], firstId: "zzz", fillRest: true }),
    );
    expect(amounts(stray.rows)).toEqual({ a: 100, b: 150 });
  });

  it("pins already equal the total: firstId adds no zero pin and stays in the fill [a zero row for b]", () => {
    const p = ok(
      planAllocation({
        total: 100,
        targets: [FA, FB, FC],
        pinned: [{ id: "a", amount: 100 }],
        firstId: "b",
        fillRest: true,
      }),
    );
    expect(p.rows).toEqual([{ id: "a", amount: 100 }]);
  });

  it("firstId on the newest of 201 targets is placed first [TARGET_CAP]", () => {
    const many = Array.from({ length: 201 }, (_, i) =>
      t(
        `t${String(i).padStart(3, "0")}`,
        `INV-${i}`,
        `2026-01-01T00:00:${String(i % 60).padStart(2, "0")}Z`,
        `2026-02-01T00:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}Z`,
        10,
      ),
    );
    const newest = sortForAllocation(many)[200]!.id;
    const p = ok(planAllocation({ total: 25, targets: many, firstId: newest, fillRest: true }));
    expect(p.rows[0]).toEqual({ id: newest, amount: 10 });
    expect(p.allocated).toBe(25);
    expect(p.rows.length).toBeLessThanOrEqual(MAX_ALLOCATION_ROWS);
  });

  it("excess is credit only when nothing else is owed", () => {
    const p = ok(
      planAllocation({ total: 400, targets: [FA, FB, FC], firstId: "c", fillRest: true }),
    );
    expect(p.rows).toEqual([
      { id: "c", amount: 50 },
      { id: "a", amount: 100 },
      { id: "b", amount: 200 },
    ]);
    expect(p.excess).toBe(50);
  });
});

describe("W-1491 P3 planAllocationForSources (T22)", () => {
  const i1 = t("i1", "INV-1", "2026-11-01T00:00:00Z", "2026-11-01T00:00:00Z", 100);
  const i2 = t("i2", "INV-2", "2026-11-02T00:00:00Z", "2026-11-02T00:00:00Z", 30);
  const i3 = t("i3", "INV-3", "2026-11-03T00:00:00Z", "2026-11-03T00:00:00Z", 50.5);
  const done = (r: ReturnType<typeof planAllocationForSources>) => {
    if (!r.ok) throw new Error(`expected a plan, got ${r.code}`);
    return r.sources;
  };

  it("one source equals planAllocation, and seenBalance is the balance before the row", () => {
    const got = done(planAllocationForSources([{ id: "a1", amount: 120 }], [i1, i2]));
    const want = ok(planAllocation({ total: 120, targets: [i1, i2], fillRest: true }));
    expect(got[0].rows.map(({ id, amount }) => ({ id, amount }))).toEqual(want.rows);
    expect(got[0].rows.map((r) => r.seenBalance)).toEqual([100, 30]);
  });

  it("oldest first across several advances: 60.00 then 40.00 and 10.00, with seen 100.00, 40.00 and 30.00", () => {
    const got = done(
      planAllocationForSources(
        [
          { id: "a1", amount: 60 },
          { id: "a2", amount: 50 },
        ],
        [i2, i1], // targets given newest first: the planner's order still puts INV-1 first
      ),
    );
    expect(got[0].rows).toEqual([{ id: "i1", amount: 60, seenBalance: 100 }]);
    expect(got[1].rows).toEqual([
      { id: "i1", amount: 40, seenBalance: 40 },
      { id: "i2", amount: 10, seenBalance: 30 },
    ]);
  });

  it("a partial last invoice: 150.00 over 100.00, 30.00 and 50.50 leaves 20.00 of 50.50 for the next advance", () => {
    const got = done(
      planAllocationForSources(
        [
          { id: "a1", amount: 150 },
          { id: "a2", amount: 40 },
        ],
        [i1, i2, i3],
      ),
    );
    expect(got[0].rows).toEqual([
      { id: "i1", amount: 100, seenBalance: 100 },
      { id: "i2", amount: 30, seenBalance: 30 },
      { id: "i3", amount: 20, seenBalance: 50.5 },
    ]);
    expect(got[1].rows).toEqual([{ id: "i3", amount: 30.5, seenBalance: 30.5 }]);
  });

  it("half a cent rounds the way planAllocation does: 33.335 places 33.34", () => {
    const got = done(planAllocationForSources([{ id: "a1", amount: 33.335 }], [i1]));
    expect(got[0].rows).toEqual([{ id: "i1", amount: 33.34, seenBalance: 100 }]);
    expect(isWholeCents(got[0].rows[0].amount)).toBe(true);
  });

  it("an advance larger than everything owed places only what is owed; summed placements equal the one-total plan", () => {
    const sources = [
      { id: "a1", amount: 33.33 },
      { id: "a2", amount: 66.67 },
      { id: "a3", amount: 500 },
    ];
    const got = done(planAllocationForSources(sources, [i1, i2, i3]));
    const sum: Record<string, number> = {};
    for (const s of got)
      for (const r of s.rows) sum[r.id] = roundMoney((sum[r.id] ?? 0) + r.amount);
    expect(sum).toEqual({ i1: 100, i2: 30, i3: 50.5 });
    const one = ok(planAllocation({ total: 600, targets: [i1, i2, i3], fillRest: true }));
    expect(sum).toEqual(amounts(one.rows));
  });

  it("empty inputs: no sources is an empty plan, no targets gives each source no rows, a zero source places nothing", () => {
    expect(done(planAllocationForSources([], [i1]))).toEqual([]);
    expect(done(planAllocationForSources([{ id: "a1", amount: 10 }], []))).toEqual([
      { id: "a1", rows: [] },
    ]);
    expect(done(planAllocationForSources([{ id: "a1", amount: 0 }], [i1]))).toEqual([
      { id: "a1", rows: [] },
    ]);
  });

  it("does not change its inputs", () => {
    const targets = [{ ...i1 }, { ...i2 }];
    planAllocationForSources([{ id: "a1", amount: 120 }], targets);
    expect(targets.map((x) => x.balance)).toEqual([100, 30]);
  });
});
