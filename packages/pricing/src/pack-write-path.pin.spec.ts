import { PACK_WRITE_PATH_COMPLETE } from "./pack-write-path";

describe("PACK_WRITE_PATH_COMPLETE pin (SA-1041 A-1)", () => {
  it("stays false: only the pack row moves the five columns, so the pack row is base", () => {
    // A flip must be re-ruled by the SA. Amendment 1 (2026-12-02, B1581): while this constant is false,
    // `buildLadderView` reads a pack tier (2-5) whose Auto bit sits over a positive number that is not a copy of
    // Retail as SET, because fold A2 stores a real Auto tier as 0 and the column is what `getTierPrice` bills.
    // The PR that flips the constant must ship all of these first:
    // (a) `OUTSIDE_WRITERS` is empty: every writer goes through the write path or `explicitPackMask`;
    // (b) a normalizer, run in a DB sitting with a fresh backup and a dry run, on every tenant: for tiers 2-5, where
    //     the bit is set AND the column is above 0 AND `roundMoney(column) !== roundMoney(pricePerUnit)`, clear the
    //     bit and keep the number. What to store for a Retail copy under a bit is settled in the flip ruling;
    // (c) a read-only count of selector (b) that returns 0 on every tenant after the normalizer;
    // (d) the pre-flip branch of `buildLadderView` and this paragraph are removed in the same PR, and the
    //     `writePathComplete` option goes with them.
    // A stale row that survives the flip would read as Auto again and the next Save would wipe it.
    // Expected post-flip rule: a save whose materialized pack differs from the stored columns is base.
    expect(PACK_WRITE_PATH_COMPLETE).toBe(false);
  });
});
