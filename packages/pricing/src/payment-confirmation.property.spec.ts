/**
 * W-1505 U0: property tests for the ONE confirmed-payment rule (F03): only PAID rows count toward
 * what an invoice has collected, and splitConfirmed's three buckets always add up to that figure.
 * Amounts are whole cents, and sums are compared in integer cents through roundMoney.
 */
import fc from "fast-check";
import { roundMoney } from "./pricing";
import {
  ADVANCE_METHOD,
  CONFIRMED_STATUS,
  CREDIT_NOTE_METHOD,
  splitConfirmed,
  sumConfirmed,
} from "./payment-confirmation";

// Deterministic in CI (R-475): one fixed seed for every property here; set FC_SEED to explore other
// inputs locally. On failure fast-check reports "{ seed, path }" and the counterexample, so a red
// run replays exactly with FC_SEED=<seed>.
const FC_SEED = Number(process.env.FC_SEED ?? 1505);
fc.configureGlobal({ seed: FC_SEED });

const STATUSES = ["PAID", "DRAFT", "PENDING", "VOID"] as const;
const METHODS = ["CASH", "CHECK", "ACH", CREDIT_NOTE_METHOD, ADVANCE_METHOD] as const;

const row = fc.record({
  cents: fc.integer({ min: 0, max: 10_000_000 }),
  status: fc.constantFrom(...STATUSES),
  method: fc.constantFrom(...METHODS),
});
const rows = fc.array(row, { maxLength: 40 });
const asPayments = (rs: Array<{ cents: number; status: string; method: string }>) =>
  rs.map((r) => ({ amount: r.cents / 100, status: r.status, method: r.method }));
const paidCents = (rs: Array<{ cents: number; status: string }>) =>
  rs.filter((r) => r.status === CONFIRMED_STATUS).reduce((s, r) => s + r.cents, 0);

describe("sumConfirmed (W-1505 U0)", () => {
  it("sums only PAID rows: DRAFT, PENDING and VOID add nothing [a PENDING cheque counted]", () => {
    fc.assert(
      fc.property(rows, (rs) => roundMoney(sumConfirmed(asPayments(rs))) === paidCents(rs) / 100),
      { numRuns: 500 },
    );
  });

  it("does not depend on row order", () => {
    fc.assert(
      fc.property(rows, (rs) => {
        const reversed = [...rs].reverse();
        return (
          roundMoney(sumConfirmed(asPayments(rs))) ===
          roundMoney(sumConfirmed(asPayments(reversed)))
        );
      }),
      { numRuns: 300 },
    );
  });

  it("reads a Decimal-like string amount the same as a number, and an absent array as 0", () => {
    fc.assert(
      fc.property(rows, (rs) => {
        const asText = rs.map((r) => ({ amount: (r.cents / 100).toFixed(2), status: r.status }));
        return roundMoney(sumConfirmed(asText)) === paidCents(rs) / 100;
      }),
      { numRuns: 200 },
    );
    expect(sumConfirmed(null)).toBe(0);
    expect(sumConfirmed(undefined)).toBe(0);
  });
});

describe("splitConfirmed (W-1505 U0)", () => {
  it("cash + credit applied + advance applied = sumConfirmed, with each bucket from its own method", () => {
    fc.assert(
      fc.property(rows, (rs) => {
        const s = splitConfirmed(asPayments(rs));
        const paid = rs.filter((r) => r.status === CONFIRMED_STATUS);
        const byMethod = (m: string) =>
          paid.filter((r) => r.method === m).reduce((t, r) => t + r.cents, 0);
        const credit = byMethod(CREDIT_NOTE_METHOD);
        const advance = byMethod(ADVANCE_METHOD);
        return (
          roundMoney(s.creditApplied) === credit / 100 &&
          roundMoney(s.advanceApplied) === advance / 100 &&
          roundMoney(s.cash) === (paidCents(rs) - credit - advance) / 100 &&
          roundMoney(s.cash + s.creditApplied + s.advanceApplied) ===
            roundMoney(sumConfirmed(asPayments(rs)))
        );
      }),
      { numRuns: 500 },
    );
  });
});
