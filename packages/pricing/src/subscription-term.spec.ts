/**
 * SA-1304 Y2 (W-1433), `subscription-term.ts`: the one home for term money (a month or a year).
 * Every figure here is pinned on its own wrong value; the parity with `priceSubscription` lives in
 * apps/api (`run-rate-parity.spec.ts`), because it imports both.
 */
import * as pricing from "./index";
import {
  NO_SNAPSHOT_BEFORE_Y4A,
  addonCyclePrice,
  annualFromMonthly,
  isRunRateYearly,
  monthlyRunRate,
  periodMonths,
  prorateDaily,
  prorateTerm,
  runRateDelta,
  termDaysBetween,
  yearSaving,
  type RunRateRow,
} from "./subscription-term";

const monthlyRow = (base: number | null, discount: number | null = null): RunRateRow => ({
  basePriceSnapshot: base,
  discount,
  annualPriceSnapshot: null,
});
const yearlyRow = (
  annual: number,
  base: number | null = null,
  discount: number | null = null,
): RunRateRow => ({
  basePriceSnapshot: base,
  discount,
  annualPriceSnapshot: annual,
});

describe("annualFromMonthly / addonCyclePrice", () => {
  it.each([
    [99, 990],
    [249, 2490],
    [33.33, 333.3], // 33.33 * 10 is 333.29999999999995 unrounded
    [0.07, 0.7],
  ])("annualFromMonthly(%s) = %s (whole cents)", (m, y) => {
    expect(annualFromMonthly(m)).toBe(y);
  });

  it("a month add-on is its monthly price, a year add-on is ten months of it", () => {
    expect(addonCyclePrice(7, "month")).toBe(7);
    expect(addonCyclePrice(7, "year")).toBe(70);
    expect(addonCyclePrice(33.33, "year")).toBe(333.3);
    expect(addonCyclePrice(33.333, "month")).toBe(33.33);
  });
});

describe("termDaysBetween (UTC, ceil, never negative)", () => {
  it("counts the remaining days", () => {
    expect(
      termDaysBetween(new Date("2026-07-15T00:00:00Z"), new Date("2026-07-31T00:00:00Z")),
    ).toBe(16);
    expect(
      termDaysBetween(new Date("2026-07-15T00:00:00Z"), new Date("2026-07-15T06:00:00Z")),
    ).toBe(1);
  });
  it("is never negative", () => {
    expect(
      termDaysBetween(new Date("2026-07-31T00:00:00Z"), new Date("2026-07-15T00:00:00Z")),
    ).toBe(0);
  });

  it("barrel: the index exports termDaysBetween, and the order-date daysBetween (day strings) still stands", () => {
    // order-date.ts exports `daysBetween(string, string)` through the index; the Date version could not share its name (TS2308).
    expect(typeof pricing.termDaysBetween).toBe("function");
    expect(pricing.daysBetween("2026-07-15", "2026-07-31")).toBe(16);
    expect(
      pricing.termDaysBetween(new Date("2026-07-15T00:00:00Z"), new Date("2026-07-31T00:00:00Z")),
    ).toBe(16);
  });
});

describe("prorateDaily / periodMonths (moved from billing-math, A4)", () => {
  it.each([
    [12, 6.4],
    [15, 8.0],
    [39, 20.8],
    [49, 26.13],
  ])("30-day cycle, 16 days left: monthly $%d -> $%s", (m, expected) => {
    expect(prorateDaily(m, 16, 30)).toBe(expected);
  });
  it("clamps days to [0, cycle] and a non-positive cycle is 0", () => {
    expect(prorateDaily(30, 40, 30)).toBe(30);
    expect(prorateDaily(30, -5, 30)).toBe(0);
    expect(prorateDaily(30, 10, 0)).toBe(0);
  });
  it("periodMonths: a calendar month is 1, 90 days is 3, 180 days is 6, never below 1", () => {
    const d = (s: string) => new Date(`${s}T00:00:00Z`);
    expect(periodMonths(d("2026-07-01"), d("2026-08-01"))).toBe(1);
    expect(periodMonths(d("2026-07-01"), d("2026-09-29"))).toBe(3);
    expect(periodMonths(d("2026-07-01"), d("2026-12-28"))).toBe(6);
    expect(periodMonths(d("2026-07-01"), d("2026-07-03"))).toBe(1);
  });
});

describe("prorateTerm(amount, termStart, termEnd, now)", () => {
  const start = new Date("2026-01-01T00:00:00Z");
  const end = new Date("2027-01-01T00:00:00Z"); // a 365-day term

  it("charges the remaining share of the term, rounded to the cent", () => {
    // 183 of 365 days left on 2026-07-02: 120 * 183 / 365 = 60.1643...
    expect(prorateTerm(120, start, end, new Date("2026-07-02T00:00:00Z"))).toBe(60.16);
  });
  it("is the full amount at the start and 0 at or after the end", () => {
    expect(prorateTerm(990, start, end, start)).toBe(990);
    expect(prorateTerm(990, start, end, end)).toBe(0);
    expect(prorateTerm(990, start, end, new Date("2027-03-01T00:00:00Z"))).toBe(0);
  });
  it("a month term prorates exactly like prorateDaily", () => {
    const ms = new Date("2026-07-01T00:00:00Z");
    const me = new Date("2026-07-31T00:00:00Z");
    expect(prorateTerm(39, ms, me, new Date("2026-07-15T00:00:00Z"))).toBe(
      prorateDaily(39, 16, 30),
    );
  });
  it("a non-positive term is 0", () => {
    expect(prorateTerm(50, end, start, start)).toBe(0);
  });
});

describe("yearSaving(monthly, chargedYear) = 12 x monthly - chargedYear, hidden at <= 0", () => {
  it("12x is no saving: hidden", () => {
    expect(yearSaving(99, 1188)).toBeNull();
  });
  it("11x saves one month, 10x saves two", () => {
    expect(yearSaving(99, 1089)).toBe(99);
    expect(yearSaving(99, 990)).toBe(198);
  });
  it("a year dearer than 12 months is hidden, never negative", () => {
    expect(yearSaving(99, 1200)).toBeNull();
    expect(yearSaving(99, 5000)).toBeNull();
  });
  it("whole cents: 33.33 at 10x saves 66.66", () => {
    expect(yearSaving(33.33, annualFromMonthly(33.33))).toBe(66.66);
  });
});

describe("the MRR helpers: one twelfth of each yearly line, rounded to the cent", () => {
  it("isRunRateYearly is the snapshot being set", () => {
    expect(isRunRateYearly(monthlyRow(99))).toBe(false);
    expect(isRunRateYearly(yearlyRow(990))).toBe(true);
    expect(isRunRateYearly(yearlyRow(0))).toBe(true); // a free first year is still a year
  });

  it("a MONTHLY row is base - discount + add-ons, today's priceSubscription", () => {
    expect(monthlyRunRate(monthlyRow(99, 9), [{ priceSnapshot: 7, quantity: 3 }])).toBe(111);
    expect(monthlyRunRate(monthlyRow(null), [])).toBe(0);
    expect(monthlyRunRate(monthlyRow(33.33), [{ priceSnapshot: 0.07, quantity: 3 }])).toBe(33.54);
  });

  it("3 x $7 on a yearly row is 17.50 (qty applied before rounding)", () => {
    expect(monthlyRunRate(yearlyRow(0), [{ priceSnapshot: 7, quantity: 3 }])).toBe(17.5);
  });

  it("990 + two $7 lines is 94.16 (each line rounded on its own)", () => {
    expect(
      monthlyRunRate(yearlyRow(990), [
        { priceSnapshot: 7, quantity: 1 },
        { priceSnapshot: 7, quantity: 1 },
      ]),
    ).toBe(94.16);
  });

  it("a 99 plan with a 900 override is 75.00: the stored year figure, never 10x the list", () => {
    expect(monthlyRunRate(yearlyRow(900, 99))).toBe(75);
  });

  it("the discount is its own yearly line, one twelfth of ten months of it, subtracted", () => {
    // 990/12 = 82.50; a $10 monthly discount is 100/12 = 8.33.
    expect(monthlyRunRate(yearlyRow(990, 99, 10))).toBe(74.17);
  });

  it("runRateDelta is after - before, whole cents", () => {
    // A legacy 499 monthly row converted to online yearly 4990: 415.83 - 499.
    expect(runRateDelta({ row: monthlyRow(499) }, { row: yearlyRow(4990, 499) })).toBe(-83.17);
    // Add-on qty 1 -> 3 on a monthly row.
    expect(
      runRateDelta(
        { row: monthlyRow(99), addons: [{ priceSnapshot: 7, quantity: 1 }] },
        { row: monthlyRow(99), addons: [{ priceSnapshot: 7, quantity: 3 }] },
      ),
    ).toBe(14);
    expect(runRateDelta({ row: yearlyRow(990) }, { row: yearlyRow(990) })).toBe(0);
  });

  it("NO_SNAPSHOT_BEFORE_Y4A is null: every row is MONTHLY until Y4a adds the column", () => {
    expect(NO_SNAPSHOT_BEFORE_Y4A).toBeNull();
    expect(
      isRunRateYearly({ basePriceSnapshot: 99, annualPriceSnapshot: NO_SNAPSHOT_BEFORE_Y4A }),
    ).toBe(false);
  });

  it("annualPriceSnapshot is REQUIRED on the row type (N4): a narrow select that omits it fails tsc", () => {
    // @ts-expect-error annualPriceSnapshot is missing: the key is required, never optional.
    const omitted: RunRateRow = { basePriceSnapshot: 99, discount: null };
    expect(omitted).toBeDefined();
  });
});
