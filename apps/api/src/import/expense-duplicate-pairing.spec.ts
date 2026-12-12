import { pairExpenseDuplicates as pair } from "./expense-duplicate-pairing";

// "-" = no reference. Each case runs in every row order; the count of skipped rows and the
// multiset of kept references must not depend on order.
const perms = <T>(a: T[]): T[][] =>
  a.length <= 1
    ? [a]
    : a.flatMap((x, i) => perms([...a.slice(0, i), ...a.slice(i + 1)]).map((p) => [x, ...p]));
const ref = (s: string) => (s === "-" ? "" : s);
const kept = (file: string[], hist: string[]) =>
  pair(file.map(ref), hist.map(ref))
    .map((s, i) => (s ? null : file[i]))
    .filter((x): x is string => x !== null)
    .sort();

describe("pairExpenseDuplicates (W-2015)", () => {
  it.each<[string, string[], string[], string[]]>([
    ["equal rows, no history", ["-", "-"], [], ["-", "-"]],
    ["equal rows, one in history", ["-", "-"], ["-"], ["-"]],
    ["equal rows, all in history", ["-", "-"], ["-", "-"], []],
    ["history larger than file", ["-"], ["-", "-", "-"], []],
    ["different refs are different", ["R1", "R2"], ["R1"], ["R2"]],
    ["two different references never pair", ["R2"], ["R1"], ["R2"]],
    ["same ref twice in a file is one document", ["R1", "R1"], [], ["R1"]],
    ["same ref again across files", ["R1"], ["R1"], []],
    ["blank row with R1 history: R1 stays matched", ["-", "R1"], ["R1"], ["-"]],
    ["blank history with R1 in file", ["R1", "-"], ["-"], ["R1"]],
    ["blank row absorbs unmatched ref history", ["-", "R1"], ["R1", "R2"], []],
    ["R1,R2 history, blank + R1 file", ["-", "R1"], ["R1", "R2"], []],
    ["case and spaces ignored", [" inv-1 "], ["INV-1"], []],
    ["ref row falls back to a blank history expense", ["R1"], ["-"], []],
  ])("%s", (_n, file, hist, expected) => {
    for (const p of perms(file)) expect(kept(p, hist)).toEqual([...expected].sort());
  });

  it("imported = max(0, file - history) for equal rows", () => {
    for (let n = 1; n <= 3; n++)
      for (let m = 0; m <= 3; m++)
        expect(kept(Array(n).fill("-"), Array(m).fill("-"))).toHaveLength(Math.max(0, n - m));
  });
});
