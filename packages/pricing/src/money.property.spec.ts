/**
 * W-1505 U0: property tests over the money helpers every app imports (`@routeflow/pricing`).
 *
 * Amounts are generated as whole cents and divided by 100, so each property states an exact
 * money fact instead of a float tolerance. Every assertion compares against a value computed in
 * integer cents, so a helper that drops, doubles or mis-rounds a cent fails on the wrong value.
 * The money release gate (U1) reuses these; the PACK's shared `money-checks.cjs` lands there.
 */
import fc from "fast-check";
import { computeLineSubtotal, isWholeCents, normalizeBoxesPieces, roundMoney } from "./pricing";
import { fromCents, toCents } from "./cents";

// Deterministic in CI (R-475): one fixed seed for every property here; set FC_SEED to explore other
// inputs locally. On failure fast-check reports "{ seed, path }" and the counterexample, so a red
// run replays exactly with FC_SEED=<seed>.
const FC_SEED = Number(process.env.FC_SEED ?? 1505);
fc.configureGlobal({ seed: FC_SEED });

const RUNS = { numRuns: 500 };
const cents = fc.integer({ min: 0, max: 100_000_000 }); // $0 to $1,000,000.00
const signedCents = fc.integer({ min: -100_000_000, max: 100_000_000 });
const pack = fc.integer({ min: 2, max: 144 });
const count = fc.integer({ min: 0, max: 10_000 });

// roundMoney pre-rounds |x| * 100 to 4 decimals (toFixed(4)) before Math.round, so a value within
// 0.5e-4 cents (5e-7 dollars) below a half cent is lifted onto it and rounds up: 0.004999995 -> 0.01,
// a move of 0.005000005. The pre-round is deliberate (it absorbs float noise such as 1.005 * 100 =
// 100.49999999999999), so the honest bound is half a cent plus that pre-round tolerance (+ float eps).
const HALF_CENT_WITH_PRE_ROUND = 0.005 + 5e-7 + 1e-9;

describe("roundMoney (W-1505 U0)", () => {
  it("lifts a value within the pre-round tolerance of a half cent, and stays inside the bound [R-475]", () => {
    expect(roundMoney(0.004999995)).toBe(0.01);
    expect(Math.abs(roundMoney(0.004999995) - 0.004999995)).toBeLessThanOrEqual(
      HALF_CENT_WITH_PRE_ROUND,
    );
    expect(roundMoney(-0.004999995)).toBe(-0.01);
  });

  it("does not lift a value outside the pre-round tolerance: 0.0049994 -> 0 [R-490]", () => {
    // Pins the tolerance's width: a roundMoney that rounded to 2 places first (or used a wider
    // pre-round) would lift this to 0.01 and still pass every other case here.
    expect(roundMoney(0.0049994)).toBe(0);
    expect(roundMoney(-0.0049994) + 0).toBe(0); // -0 from the sign split
  });

  it("leaves a whole-cent amount exactly as it is [a cent moved]", () => {
    fc.assert(
      fc.property(signedCents, (c) => roundMoney(c / 100) === c / 100),
      RUNS,
    );
  });

  it("rounds a half cent away from zero [2.135 -> 2.14]", () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 10_000_000 }), (c) => {
        const half = (2 * c + 1) / 200; // c.5 cents
        return roundMoney(half) === (c + 1) / 100 && roundMoney(-half) === -(c + 1) / 100;
      }),
      RUNS,
    );
  });

  it("is idempotent, symmetric in sign, and never moves more than half a cent", () => {
    fc.assert(
      fc.property(fc.double({ min: -1e6, max: 1e6, noNaN: true }), (x) => {
        const r = roundMoney(x);
        return (
          isWholeCents(r) &&
          roundMoney(r) === r &&
          roundMoney(-x) === -r + 0 &&
          Math.abs(r - x) <= HALF_CENT_WITH_PRE_ROUND
        );
      }),
      RUNS,
    );
  });

  it("turns a non-finite input into 0, never NaN", () => {
    for (const x of [NaN, Infinity, -Infinity]) expect(roundMoney(x)).toBe(0);
  });
});

describe("toCents / fromCents (W-1505 U0)", () => {
  it("round-trips every whole-cent amount [19.99 -> 1998]", () => {
    fc.assert(
      fc.property(cents, (c) => toCents(c / 100) === c && fromCents(c) === c / 100),
      RUNS,
    );
  });

  it("agrees with roundMoney for any non-negative amount", () => {
    fc.assert(
      fc.property(fc.double({ min: 0, max: 1e6, noNaN: true }), (x) => {
        const c = toCents(x);
        return Number.isInteger(c) && c / 100 === roundMoney(x);
      }),
      RUNS,
    );
  });

  it("refuses a negative price and fractional cents instead of billing a wrong figure", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 1_000_000 }), (c) => {
        expect(() => toCents(-c / 100)).toThrow(RangeError);
        expect(() => fromCents(c + 0.5)).toThrow(RangeError);
        return true;
      }),
      { numRuns: 100 },
    );
  });
});

describe("normalizeBoxesPieces (W-1505 U0)", () => {
  it("keeps boxes x pack + pieces = qty with pieces below one box", () => {
    fc.assert(
      fc.property(count, count, pack, (boxes, pieces, upb) => {
        const n = normalizeBoxesPieces({ boxes, pieces, unitsPerBox: upb });
        return (
          n.qty === boxes * upb + pieces &&
          n.boxes! * upb + n.pieces! === n.qty &&
          n.pieces! >= 0 &&
          n.pieces! < upb
        );
      }),
      RUNS,
    );
  });

  it("gives the same split from a piece qty as from the boxes and pieces that make it", () => {
    fc.assert(
      fc.property(count, count, pack, (boxes, pieces, upb) => {
        const fromSplit = normalizeBoxesPieces({ boxes, pieces, unitsPerBox: upb });
        const fromQty = normalizeBoxesPieces({ qty: boxes * upb + pieces, unitsPerBox: upb });
        expect(fromQty).toEqual(fromSplit);
        return true;
      }),
      RUNS,
    );
  });

  it("never returns a negative or fractional quantity, boxed or not", () => {
    fc.assert(
      fc.property(
        fc.double({ min: -1e4, max: 1e4, noNaN: true }),
        fc.integer({ min: 0, max: 144 }),
        (q, upb) => {
          const n = normalizeBoxesPieces({ qty: q, unitsPerBox: upb });
          return (
            Number.isInteger(n.qty) && n.qty >= 0 && (upb > 1 ? n.pieces! < upb : n.boxes === null)
          );
        },
      ),
      RUNS,
    );
  });
});

describe("computeLineSubtotal (W-1505 U0)", () => {
  it("prices a non-boxed line at exactly price x qty, in whole cents", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 1_000_000 }),
        fc.integer({ min: 0, max: 1_000 }),
        (p, q) => {
          const sub = computeLineSubtotal({ unitPrice: p / 100, qty: q });
          return sub === (p * q) / 100 && isWholeCents(sub);
        },
      ),
      RUNS,
    );
  });

  it("prices whole boxes at the box price and loose pieces pro rata, never qty x box price [B644]", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 100_000 }),
        fc.integer({ min: 0, max: 500 }),
        pack,
        (p, boxes, upb) => {
          const whole = computeLineSubtotal({
            unitPrice: p / 100,
            qty: boxes * upb,
            boxes,
            pieces: 0,
            unitsPerBox: upb,
          });
          const fullBoxAsPieces = computeLineSubtotal({
            unitPrice: p / 100,
            qty: (boxes + 1) * upb,
            boxes,
            pieces: upb,
            unitsPerBox: upb,
          });
          const oneMoreBox = computeLineSubtotal({
            unitPrice: p / 100,
            qty: (boxes + 1) * upb,
            boxes: boxes + 1,
            pieces: 0,
            unitsPerBox: upb,
          });
          return whole === (p * boxes) / 100 && fullBoxAsPieces === oneMoreBox;
        },
      ),
      RUNS,
    );
  });

  it("never goes below zero or above the full line when units are given free", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 100_000 }),
        fc.integer({ min: 0, max: 500 }),
        fc.integer({ min: 0, max: 1_000 }),
        (p, q, free) => {
          const full = computeLineSubtotal({ unitPrice: p / 100, qty: q });
          const sub = computeLineSubtotal({ unitPrice: p / 100, qty: q, freeUnits: free });
          return sub >= 0 && sub <= full && sub === (p * Math.max(0, q - free)) / 100;
        },
      ),
      RUNS,
    );
  });
});
