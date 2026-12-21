import { Prisma } from "@prisma/client";
import { BadRequestException } from "@nestjs/common";
import { assertExpiryDay, expiryFigures, oldestReachedExpiry, type ExpiryLot } from "./lot-expiry";

/** W-2481: the pure expiry figures. Today is 2026-12-21 throughout; the window is 30 days. */
const TODAY = "2026-12-21";
const CUTOFF = "2027-01-20";
const D = (n: number) => new Prisma.Decimal(n);
const at = (day: string) => new Date(`${day}T12:00:00.000Z`);
const lot = (qty: number, expiryDay: string | null, received: string): ExpiryLot => ({
  qty: D(qty),
  expiryDay,
  purchaseDate: at(received),
  createdAt: at(received),
});
const plus = (n: number) =>
  new Date(Date.parse(`${TODAY}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

describe("expiryFigures (W-2481)", () => {
  it("a newer undated lot never hides a dated lot that may still be on hand", () => {
    const row = expiryFigures(
      D(100),
      [lot(100, plus(10), "2026-11-01"), lot(100, null, "2026-12-01")],
      TODAY,
      CUTOFF,
    );
    expect(row).toMatchObject({
      mayRemainUpTo: 100,
      likelyIfOldestFirst: 0,
      likelyExpiry: null,
      noDateAtLeast: 0,
    });
  });

  it("the oldest-first figure is an estimate and is never named a minimum", () => {
    const row = expiryFigures(
      D(100),
      [lot(100, null, "2026-10-01"), lot(100, plus(10), "2026-12-01")],
      TODAY,
      CUTOFF,
    );
    expect(row).toMatchObject({ likelyIfOldestFirst: 100, mayRemainUpTo: 100 });
    expect(Object.keys(row!).sort()).toEqual(
      [
        "earliestExpiry",
        "receiptsInWindow",
        "pastDateReceipts",
        "mayRemainUpTo",
        "noDateAtLeast",
        "likelyIfOldestFirst",
        "likelyExpiry",
      ].sort(),
    );
  });

  it("stock with no lot is a floor, never a maximum", () => {
    const row = expiryFigures(D(200), [lot(100, plus(10), "2026-12-01")], TODAY, CUTOFF);
    expect(row).toMatchObject({ noDateAtLeast: 100, mayRemainUpTo: 100 });
    expect(row).not.toHaveProperty("noDateUpTo");
  });

  it("one row per product however many dated receipts", () => {
    const lots = Array.from({ length: 16 }, (_, i) =>
      lot(100, plus(-98 + i * 7), plus(-104 + i * 7)),
    );
    const row = expiryFigures(D(250), lots, TODAY, CUTOFF);
    expect(row).toMatchObject({
      receiptsInWindow: 16,
      pastDateReceipts: 14,
      mayRemainUpTo: 250,
      likelyIfOldestFirst: 250,
      // the third-newest lot (index 13) is the oldest one the newest-first walk reaches
      likelyExpiry: lots[13].expiryDay,
    });
  });

  it("zero or negative stock gives no row and no negative figure", () => {
    const lots = [lot(100, plus(5), "2026-12-01")];
    expect(expiryFigures(D(-5), lots, TODAY, CUTOFF)).toBeNull();
    expect(expiryFigures(D(0), lots, TODAY, CUTOFF)).toBeNull();
  });

  it("a sold-through old receipt stays in the limit and leaves the estimate", () => {
    const row = expiryFigures(
      D(100),
      [lot(100, plus(-1), "2026-10-01"), lot(100, plus(200), "2026-12-01")],
      TODAY,
      CUTOFF,
    );
    expect(row).toMatchObject({
      earliestExpiry: plus(-1),
      pastDateReceipts: 1,
      mayRemainUpTo: 100,
      likelyIfOldestFirst: 0,
    });
  });

  it("a restocked return raises the no-date floor, not a dated figure", () => {
    const row = expiryFigures(D(150), [lot(100, plus(10), "2026-12-01")], TODAY, CUTOFF);
    expect(row).toMatchObject({ noDateAtLeast: 50, mayRemainUpTo: 100 });
  });

  it("a receipt dated today is today, not past", () => {
    const row = expiryFigures(D(10), [lot(10, TODAY, "2026-12-01")], TODAY, CUTOFF);
    expect(row?.pastDateReceipts).toBe(0);
  });

  it("a receipt dated after the cutoff gives no row", () => {
    expect(expiryFigures(D(10), [lot(10, plus(31), "2026-12-01")], TODAY, CUTOFF)).toBeNull();
  });
});

describe("oldestReachedExpiry (W-2481)", () => {
  const parent = [lot(100, "2026-12-01", "2026-10-01"), lot(100, "2027-03-01", "2026-11-01")];

  it("ignores a sold-through old lot", () => {
    expect(oldestReachedExpiry(D(100), parent)).toBe("2027-03-01");
  });

  it("is null when a newer undated lot covers the stock", () => {
    expect(oldestReachedExpiry(D(100), [...parent, lot(100, null, "2026-12-01")])).toBeNull();
  });
});

describe("assertExpiryDay (W-2481)", () => {
  it("the day must be real and within range", () => {
    expect(() => assertExpiryDay("2207-01-15", TODAY)).toThrow(BadRequestException);
    expect(() => assertExpiryDay("2027-02-30", TODAY)).toThrow(BadRequestException);
    expect(assertExpiryDay("2026-11-21", TODAY).toISOString()).toBe("2026-11-21T00:00:00.000Z");
  });
});
