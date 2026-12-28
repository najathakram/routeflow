import { unusedFound, type TypedCount, type UsedFound } from "./typed-count";

/** W-3410: which found pieces are still free. The doors that use it are played in `inventory/stock-today.db.spec.ts`. */
const at = (minutes: number) => new Date(Date.UTC(2026, 11, 28, 10, minutes));
const count = (minutes: number, diff: number, more: Partial<TypedCount> = {}): TypedCount => ({
  at: at(minutes),
  diff,
  ...more,
});
const used = (minutes: number, pieces: number, left = 0): UsedFound => ({
  at: at(minutes),
  pieces,
  left: at(left),
});
const free = (counts: TypedCount[], taken: UsedFound[] = []) =>
  unusedFound(counts, taken).map((f) => f.pieces);

describe("W-3410 unusedFound", () => {
  it.each([
    ["one count found 10", [count(1, 10)], [10]],
    ["a count that fits, and one that missed 5", [count(1, 0), count(90, -5)], []],
    ["1,000 too many typed, put right after 59 minutes", [count(1, 1000), count(60, -1000)], []],
    ["the same after 61 minutes: two looks", [count(1, 1000), count(62, -1000)], [1000]],
    ["50 too few typed, put right", [count(1, -50), count(6, 50)], []],
    ["50 too few typed, put right with 3 more found", [count(1, -50), count(6, 53)], [3]],
    [
      "a third count within the hour of the second",
      [count(1, 7), count(50, 0), count(100, -7)],
      [],
    ],
    [
      "put right days later by its Amend",
      [count(1, 1000, { session: "c1" }), count(5000, -1000, { session: "c2", amends: "c1" })],
      [],
    ],
    [
      "an Amend of an older count, another count in between: two looks",
      [
        count(1, 1000, { session: "c1" }),
        count(3000, 0, { session: "c2" }),
        count(5000, -1000, { session: "c3", amends: "c1" }),
      ],
      [1000],
    ],
  ])("%s", (_name, counts, left) => expect(free(counts)).toEqual(left));

  it("an order uses up the oldest pieces found since its goods left, each once", () => {
    const counts = [count(10, 5), count(200, 5)];
    expect(free(counts, [used(300, 5)])).toEqual([5]);
    expect(unusedFound(counts, [used(300, 5)])[0].at).toEqual(at(200));
    // This order's goods left between the two counts: the first count can't have seen them.
    expect(unusedFound(counts, [used(300, 5, 100)])[0].at).toEqual(at(10));
    expect(free(counts, [used(300, 5), used(301, 5)])).toEqual([]);
  });

  it("a correction undoes the newest count, so what an older one found keeps its own time", () => {
    expect(unusedFound([count(1, 5), count(5, 1000), count(9, -1000)], [])).toMatchObject([
      { at: at(1), pieces: 5 },
    ]);
  });

  it("pieces used by an order are not taken back by a later correction", () => {
    expect(free([count(1, 10), count(30, -4)], [used(20, 8)])).toEqual([]);
  });

  it("keeps the column's three decimals", () => {
    expect(free([count(1, 0.3)], [used(2, 0.1)])).toEqual([0.2]);
  });
});
