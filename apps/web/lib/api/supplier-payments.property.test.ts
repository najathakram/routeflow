/**
 * W-1505 U0: property tests for the payment allocation contract that exists today,
 * `waterfallAllocations` (web; mobile carries the same function in lib/payments-logic.ts).
 * The laptop's A1 (W-1503) is moving allocation into `@routeflow/pricing`; when it lands, these
 * properties move with it unchanged. Amounts are whole cents, compared exactly.
 */
import fc from "fast-check";
import { roundMoney } from "@routeflow/pricing";
import { waterfallAllocations } from "./supplier-payments";

// Deterministic in CI (R-475): one fixed seed for every property here; set FC_SEED to explore other
// inputs locally. On failure fast-check reports "{ seed, path }" and the counterexample, so a red
// run replays exactly with FC_SEED=<seed>.
const FC_SEED = Number(process.env.FC_SEED ?? 1505);
fc.configureGlobal({ seed: FC_SEED });

const target = fc.record({
  id: fc.uuid(),
  dueCents: fc.integer({ min: -1_000, max: 5_000_000 }),
});
const targets = fc.uniqueArray(target, { selector: (t) => t.id, maxLength: 25 });
const total = fc.integer({ min: -1_000, max: 50_000_000 });
const run = (t: number, ts: Array<{ id: string; dueCents: number }>) =>
  waterfallAllocations(
    t / 100,
    ts.map((x) => ({ id: x.id, amountDue: x.dueCents / 100 })),
  );
const RUNS = { numRuns: 500 };

describe("waterfallAllocations (W-1505 U0)", () => {
  it("allocated + excess = the amount paid, and never more [a cent created or lost]", () => {
    fc.assert(
      fc.property(total, targets, (t, ts) => {
        const r = run(t, ts);
        const paid = Math.max(0, t);
        const sum = r.allocations.reduce((s, a) => s + Math.round(a.amount * 100), 0);
        return (
          Math.round(r.allocated * 100) === sum &&
          Math.round(r.excess * 100) === paid - sum &&
          sum <= paid
        );
      }),
      RUNS,
    );
  });

  it("gives each target a positive whole-cent amount no larger than what it owes", () => {
    fc.assert(
      fc.property(total, targets, (t, ts) => {
        const due = new Map(ts.map((x) => [x.id, x.dueCents]));
        return run(t, ts).allocations.every(
          (a) =>
            a.amount > 0 &&
            roundMoney(a.amount) === a.amount &&
            Math.round(a.amount * 100) <= due.get(a.id)!,
        );
      }),
      RUNS,
    );
  });

  it("fills in the order given: every earlier target is paid in full before a later one gets any", () => {
    fc.assert(
      fc.property(total, targets, (t, ts) => {
        const owing = ts.filter((x) => x.dueCents > 0);
        const got = run(t, ts).allocations;
        // allocations are exactly a prefix of the owing targets, in order
        if (got.some((a, i) => a.id !== owing[i]?.id)) return false;
        // all but the last allocation are paid in full
        return got.slice(0, -1).every((a, i) => Math.round(a.amount * 100) === owing[i].dueCents);
      }),
      RUNS,
    );
  });

  it("leaves excess only when every target is paid in full [overpayment silently dropped]", () => {
    fc.assert(
      fc.property(total, targets, (t, ts) => {
        const r = run(t, ts);
        if (r.excess <= 0) return true;
        const owing = ts.filter((x) => x.dueCents > 0);
        return (
          r.allocations.length === owing.length &&
          r.allocations.every((a, i) => Math.round(a.amount * 100) === owing[i].dueCents)
        );
      }),
      RUNS,
    );
  });
});
