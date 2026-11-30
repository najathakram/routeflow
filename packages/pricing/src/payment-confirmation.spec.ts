import {
  ADVANCE_METHOD,
  CASH_METHOD_FILTER,
  CONFIRMED_PAYMENT,
  CONFIRMED_STATUS,
  CREDIT_NOTE_METHOD,
  RECEIVED_METHOD_FILTER,
  resolveConfirmedAmounts,
  splitConfirmed,
  sumConfirmed,
  HELD_STATUSES,
  DEDUPE_STATUSES,
  HELD_PAYMENT,
  isHeldPayment,
  sumHeld,
  collectedDateOf,
  remainingCapacity,
  confirmedRemaining,
  editPaymentCap,
  BLOCKING_PAYMENT_STATUSES,
  BLOCKING_PAYMENT,
  isBlockingPayment,
} from "./payment-confirmation";

describe("splitConfirmed", () => {
  it("REG-B421 excludes a CREDIT_NOTE-method PAID row from cash, includes it in creditApplied", () => {
    const payments = [
      { amount: 870, status: "PAID", method: "CASH" },
      { amount: 638, status: "PAID", method: CREDIT_NOTE_METHOD },
    ];

    const result = splitConfirmed(payments);

    expect(result.cash).toBe(870);
    expect(result.creditApplied).toBe(638);
    expect(result.advanceApplied).toBe(0);
  });

  it("REG-B421 buckets an ADVANCE-method PAID row separately from cash and credit", () => {
    const payments = [
      { amount: 100, status: "PAID", method: "CHECK" },
      { amount: 50, status: "PAID", method: ADVANCE_METHOD },
    ];

    const result = splitConfirmed(payments);

    expect(result.cash).toBe(100);
    expect(result.creditApplied).toBe(0);
    expect(result.advanceApplied).toBe(50);
  });

  it("ignores DRAFT and VOID rows the same way sumConfirmed does", () => {
    const payments = [
      { amount: 25, status: "DRAFT", method: "CASH" },
      { amount: 40, status: "VOID", method: CREDIT_NOTE_METHOD },
      { amount: 10, status: "PAID", method: "CASH" },
    ];

    expect(splitConfirmed(payments)).toEqual({ cash: 10, creditApplied: 0, advanceApplied: 0 });
  });

  it("treats every non-CREDIT_NOTE/ADVANCE method as cash (CHECK/ACH/CREDIT_CARD/ZELLE/OTHER)", () => {
    const payments = ["CHECK", "ACH", "CREDIT_CARD", "ZELLE", "OTHER"].map((method) => ({
      amount: 1,
      status: "PAID",
      method,
    }));

    expect(splitConfirmed(payments).cash).toBe(5);
  });

  it("returns all zeros for null/undefined/empty, matching sumConfirmed's tolerance", () => {
    expect(splitConfirmed(null)).toEqual({ cash: 0, creditApplied: 0, advanceApplied: 0 });
    expect(splitConfirmed(undefined)).toEqual({ cash: 0, creditApplied: 0, advanceApplied: 0 });
    expect(splitConfirmed([])).toEqual({ cash: 0, creditApplied: 0, advanceApplied: 0 });
  });

  it("REG-B421: cash + creditApplied + advanceApplied always equals sumConfirmed over the same array", () => {
    const payments = [
      { amount: 870, status: "PAID", method: "CASH" },
      { amount: 638, status: "PAID", method: CREDIT_NOTE_METHOD },
      { amount: 50, status: "PAID", method: ADVANCE_METHOD },
      { amount: 999, status: "DRAFT", method: "CASH" },
      { amount: 999, status: "VOID", method: "CASH" },
    ];

    const { cash, creditApplied, advanceApplied } = splitConfirmed(payments);

    expect(cash + creditApplied + advanceApplied).toBe(sumConfirmed(payments));
    expect(sumConfirmed(payments)).toBe(1558);
  });
});

describe("P5 defect: confirmed sums are rounded money, never a float residue", () => {
  // $0.70 + $0.10 as floats is 0.7999999999999999; every figure these return is a monetary write or a DTO field.
  const paid = (amount: number, method = "CASH") => ({ amount, method, status: CONFIRMED_STATUS });

  it("splitConfirmed: cash, creditApplied and advanceApplied are each exactly 0.8 after 0.70 + 0.10", () => {
    expect(splitConfirmed([paid(0.7), paid(0.1)]).cash).toBe(0.8);
    expect(
      splitConfirmed([paid(0.7, CREDIT_NOTE_METHOD), paid(0.1, CREDIT_NOTE_METHOD)]).creditApplied,
    ).toBe(0.8);
    expect(
      splitConfirmed([paid(0.7, ADVANCE_METHOD), paid(0.1, ADVANCE_METHOD)]).advanceApplied,
    ).toBe(0.8);
  });

  it("sumConfirmed is exactly 0.8 after 0.70 + 0.10, and still equals the three split figures", () => {
    const rows = [paid(0.7), paid(0.1), paid(0.2, CREDIT_NOTE_METHOD), paid(0.1, ADVANCE_METHOD)];
    expect(sumConfirmed([paid(0.7), paid(0.1)])).toBe(0.8);
    const s = splitConfirmed(rows);
    expect(sumConfirmed(rows)).toBe(1.1);
    expect(Math.round((s.cash + s.creditApplied + s.advanceApplied) * 100)).toBe(110);
  });

  it("half cents round away from zero: 2.675 -> 2.68 (2.675 is 2.67499999... in floats), -0.005 -> -0.01", () => {
    expect(splitConfirmed([paid(2.675)]).cash).toBe(2.68);
    expect(sumConfirmed([paid(2.675)])).toBe(2.68);
    expect(splitConfirmed([paid(-0.005, CREDIT_NOTE_METHOD)]).creditApplied).toBe(-0.01);
    expect(sumConfirmed([paid(-0.005)])).toBe(-0.01);
  });

  it("negative rows (reversals) sum to exact cents: -0.70 + -0.10 is -0.8, not -0.7999999999999999", () => {
    expect(sumConfirmed([paid(-0.7), paid(-0.1)])).toBe(-0.8);
    expect(
      splitConfirmed([paid(-0.7, ADVANCE_METHOD), paid(-0.1, ADVANCE_METHOD)]).advanceApplied,
    ).toBe(-0.8);
  });
});

describe("resolveConfirmedAmounts", () => {
  const payments = [
    { amount: 232, status: "PAID", method: "CASH" },
    { amount: 638, status: "PAID", method: CREDIT_NOTE_METHOD },
    { amount: 100, status: "PAID", method: ADVANCE_METHOD },
  ];

  it("prefers a caller's own totalPaid, defaulting missing creditApplied/advanceApplied to 0", () => {
    expect(resolveConfirmedAmounts({ totalPaid: 232 }, payments)).toEqual({
      cash: 232,
      creditApplied: 0,
      advanceApplied: 0,
    });
  });

  it("uses a caller's creditApplied/advanceApplied when given alongside totalPaid", () => {
    expect(
      resolveConfirmedAmounts(
        { totalPaid: 232, creditApplied: 638, advanceApplied: 100 },
        payments,
      ),
    ).toEqual({ cash: 232, creditApplied: 638, advanceApplied: 100 });
  });

  it("REG-B421 hardening: never mixes an old credit-inclusive totalPaid with a freshly split credit/advance -- falls back to splitConfirmed for ALL three only when totalPaid is absent", () => {
    // A caller stuck on the pre-B421 shape passes the OLD full-inclusive sum
    // (232 cash + 638 credit + 100 advance = 970) and nothing else. Deriving
    // creditApplied/advanceApplied from `payments` here would double-subtract
    // the 638 and 100 already folded into that 970. See lesson L-159.
    expect(resolveConfirmedAmounts({ totalPaid: 970 }, payments)).toEqual({
      cash: 970,
      creditApplied: 0,
      advanceApplied: 0,
    });
    // Only when totalPaid itself is absent do all three come from one split.
    expect(resolveConfirmedAmounts({}, payments)).toEqual(splitConfirmed(payments));
  });

  it("tolerates a null/undefined payments array when falling back", () => {
    expect(resolveConfirmedAmounts({}, null)).toEqual({
      cash: 0,
      creditApplied: 0,
      advanceApplied: 0,
    });
    expect(resolveConfirmedAmounts({}, undefined)).toEqual({
      cash: 0,
      creditApplied: 0,
      advanceApplied: 0,
    });
  });
});

describe("CASH_METHOD_FILTER", () => {
  it("excludes exactly CREDIT_NOTE and ADVANCE, nothing else", () => {
    expect(CASH_METHOD_FILTER).toEqual({ notIn: [CREDIT_NOTE_METHOD, ADVANCE_METHOD] });
  });
});

describe("RECEIVED_METHOD_FILTER", () => {
  it("excludes only CREDIT_NOTE, keeping ADVANCE (a customer/tenant-wide 'received' figure)", () => {
    expect(RECEIVED_METHOD_FILTER).toEqual({ not: CREDIT_NOTE_METHOD });
  });
});

describe("CONFIRMED_STATUS / CONFIRMED_PAYMENT (unchanged by B421)", () => {
  it("still matches only PAID", () => {
    expect(CONFIRMED_STATUS).toBe("PAID");
    expect(CONFIRMED_PAYMENT).toEqual({ status: "PAID" });
  });
});

// ─── Post-dated check payments PR-1 (additive-only) — HELD money vs. capacity ──────────────────

describe("DEDUPE_STATUSES", () => {
  it("is a superset of HELD_STATUSES, contains DRAFT, and never VOID", () => {
    for (const s of HELD_STATUSES) expect(DEDUPE_STATUSES).toContain(s);
    expect(DEDUPE_STATUSES).toContain("DRAFT");
    expect(DEDUPE_STATUSES).not.toContain("VOID");
  });
});

describe("HELD_STATUSES / HELD_PAYMENT / isHeldPayment", () => {
  it("HELD_STATUSES is exactly PAID and PENDING", () => {
    expect(HELD_STATUSES).toEqual(["PAID", "PENDING"]);
  });

  it("HELD_PAYMENT is the matching Prisma `in` filter", () => {
    expect(HELD_PAYMENT).toEqual({ status: { in: ["PAID", "PENDING"] } });
  });

  it.each(["PAID", "PENDING"])("isHeldPayment(%s) is true", (status) => {
    expect(isHeldPayment({ status })).toBe(true);
  });

  it.each(["DRAFT", "VOID", undefined])("isHeldPayment(%s) is false", (status) => {
    expect(isHeldPayment({ status })).toBe(false);
  });
});

describe("collectedDateOf", () => {
  it("prefers settledAt over paidAt", () => {
    expect(collectedDateOf({ settledAt: "2026-10-01", paidAt: "2026-09-01" })).toBe("2026-10-01");
  });

  it("falls back to paidAt when settledAt is null/undefined", () => {
    expect(collectedDateOf({ settledAt: null, paidAt: "2026-09-01" })).toBe("2026-09-01");
    expect(collectedDateOf({ paidAt: "2026-09-01" })).toBe("2026-09-01");
  });
});

/**
 * REG-PR1-N4: a single mixed fixture (DRAFT + PAID + PENDING + VOID) proving `sumConfirmed`,
 * `sumHeld`, and the capacity sum `remainingCapacity` subtracts are three genuinely different
 * computations — not three names for the same filter. See payment-confirmation.ts's
 * `remainingCapacity` doc for the binding N4 citation this fixture exercises.
 */
describe("sumConfirmed vs sumHeld vs capacity — REG-PR1-N4 mixed fixture", () => {
  const MIXED = [
    { amount: 100, status: "DRAFT" },
    { amount: 200, status: "PAID" },
    { amount: 50, status: "PENDING" },
    { amount: 9999, status: "VOID" },
  ];

  it("sumConfirmed counts PAID only (200)", () => {
    expect(sumConfirmed(MIXED)).toBe(200);
  });

  it("sumHeld counts PAID + PENDING (250)", () => {
    expect(sumHeld(MIXED)).toBe(250);
  });

  it("remainingCapacity subtracts DRAFT + PAID + PENDING (350), never VOID", () => {
    // total 1000, minus (100 DRAFT + 200 PAID + 50 PENDING) = 650 — VOID's 9999 must never
    // reduce capacity.
    expect(remainingCapacity(1000, MIXED)).toBe(650);
  });

  it("all three figures differ from each other on this fixture", () => {
    const confirmed = sumConfirmed(MIXED);
    const held = sumHeld(MIXED);
    const capacityConsumed = 1000 - remainingCapacity(1000, MIXED);
    expect(confirmed).not.toBe(held);
    expect(held).not.toBe(capacityConsumed);
    expect(confirmed).not.toBe(capacityConsumed);
  });
});

/**
 * PR-2 (check-payments): the N4 owner ruling (DRAFT keeps blocking void/cancel) fixes
 * `externalPaidOn`/`cancelImpact` on `isBlockingPayment`/`BLOCKING_PAYMENT_STATUSES` —
 * deliberately NOT `isHeldPayment`/`HELD_STATUSES`, which would silently drop DRAFT and reverse
 * the block master already relies on (this is the exact regression N4 flags).
 */
describe("BLOCKING_PAYMENT_STATUSES / BLOCKING_PAYMENT / isBlockingPayment", () => {
  it("BLOCKING_PAYMENT_STATUSES is exactly DRAFT, PAID, PENDING (i.e. not VOID)", () => {
    expect(BLOCKING_PAYMENT_STATUSES).toEqual(["DRAFT", "PAID", "PENDING"]);
  });

  it("BLOCKING_PAYMENT is the matching Prisma `in` filter", () => {
    expect(BLOCKING_PAYMENT).toEqual({ status: { in: ["DRAFT", "PAID", "PENDING"] } });
  });

  it.each(["DRAFT", "PAID", "PENDING"])("isBlockingPayment(%s) is true", (status) => {
    expect(isBlockingPayment({ status })).toBe(true);
  });

  it("isBlockingPayment(VOID) is false", () => {
    expect(isBlockingPayment({ status: "VOID" })).toBe(false);
  });

  it("N4 owner ruling: a DRAFT row is blocking (per isBlockingPayment) but NOT held (per isHeldPayment)", () => {
    const draft = { status: "DRAFT" };
    expect(isBlockingPayment(draft)).toBe(true);
    expect(isHeldPayment(draft)).toBe(false);
  });
});

describe("remainingCapacity", () => {
  it("returns the full total when there are no payments", () => {
    expect(remainingCapacity(500, [])).toBe(500);
    expect(remainingCapacity(500, null)).toBe(500);
    expect(remainingCapacity(500, undefined)).toBe(500);
  });

  it("a VOID-only payments array consumes no capacity", () => {
    expect(remainingCapacity(500, [{ amount: 500, status: "VOID" }])).toBe(500);
  });

  it("can go negative when payments exceed total (an overbooked allocation)", () => {
    expect(remainingCapacity(100, [{ amount: 150, status: "PAID" }])).toBe(-50);
  });

  it("rounds like every other money-returning export in this package", () => {
    expect(remainingCapacity(10.005, [{ amount: 0.001, status: "PAID" }])).toBe(10);
  });
});

describe("W-769 confirmedRemaining rounding + editPaymentCap", () => {
  it("rounds a single subtraction: 0.3 less a confirmed 0.1 is exactly 0.2 (raw float is 0.19999999999999998)", () => {
    expect(confirmedRemaining(0.3, [{ amount: 0.1, status: "PAID" }])).toBe(0.2);
  });

  it("rounds the float residue: 0.3 total less 0.1 + 0.2 confirmed is exactly 0", () => {
    expect(
      confirmedRemaining(0.3, [
        { amount: 0.1, status: "PAID" },
        { amount: 0.2, status: "PAID" },
      ]),
    ).toBe(0);
    expect(confirmedRemaining(10.1, [{ amount: 0.2, status: "PAID" }])).toBe(9.9);
  });

  it("a PAID edit is capped on CONFIRMED money: a DRAFT sibling does not reduce it", () => {
    const others = [{ amount: 40, status: "DRAFT" }];
    expect(editPaymentCap(100, others, "PAID")).toBe(100);
    expect(editPaymentCap(100, others, "DRAFT")).toBe(60);
    expect(editPaymentCap(100, others, "PENDING")).toBe(60);
  });

  it("a PAID edit sees confirmed siblings, and floors at 0", () => {
    expect(editPaymentCap(100, [{ amount: 60, status: "PAID" }], "PAID")).toBe(40);
    expect(editPaymentCap(100, [{ amount: 150, status: "PAID" }], "PAID")).toBe(0);
    expect(editPaymentCap(100, [{ amount: 150, status: "PAID" }], "DRAFT")).toBe(0);
  });

  it("ignores a VOID sibling for both", () => {
    const others = [{ amount: 999, status: "VOID" }];
    expect(editPaymentCap(100, others, "PAID")).toBe(100);
    expect(editPaymentCap(100, others, "DRAFT")).toBe(100);
  });
});
