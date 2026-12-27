import { costFields, costReadings, costSizes, pieceCostOf, type CostEntry } from "./cost-entry";

const cola = { unit: "Case", unitsPerBox: 12 };
const sizes = costSizes(cola, []);
const typed = (figure: string, per = "pack"): CostEntry => ({ figure, per });
const ask = (asTyped: number, alt: number) => ({
  code: "x",
  message: "x",
  asTyped,
  alt,
  factor: 12,
});

describe("cost entry (W-3298)", () => {
  it("sizes: the pack, its inner sizes and the piece; one entry when there is only the piece", () => {
    const inner = [{ id: "u", label: "Inner", factorToBase: 6 }];
    expect(costSizes(cola, inner, 2).map((s) => [s.ref, s.label, s.factor, s.cost])).toEqual([
      ["pack", "Case", 12, 24],
      ["u", "Inner", 6, 12],
      ["base", "Piece", 1, 2],
    ]);
    expect(costSizes({ unit: "each", unitsPerBox: 1 }, []).map((s) => s.ref)).toEqual(["pack"]);
    // a one-piece product with a named piece and a case above it: the piece is listed once
    const levels = [
      { id: "p", label: "Can", factorToBase: 1 },
      { id: "c", label: "Case", factorToBase: 24 },
    ];
    const one = costSizes({ unit: "each", unitsPerBox: null }, levels);
    expect(one.filter((s) => s.factor === 1)).toHaveLength(1);
    expect(one).toHaveLength(2);
  });

  it("a box figure over the doors' limit goes as its piece cost, as it always did", () => {
    expect(costFields(typed("1200000"), sizes)).toEqual({ unitCost: 100000 });
    expect(costFields(typed("999999"), sizes)).toMatchObject({ unitCost: 999999, per: "pack" });
  });

  it.each([
    ["47 for a piece", typed("47", "base"), ask(564, 47), 47, 3.9167],
    ["3 for a case, last bill 3 a piece", typed("3"), ask(3, 36), 0.25, 3],
    [
      "432 for a case, last bill 3 a piece: off by the pack twice",
      typed("432"),
      ask(432, 36),
      36,
      3,
    ],
  ])("%s: the two readings save the two figures the server asked about", (_n, e, a, was, other) => {
    const pieces = costReadings(e, a, sizes).map((r) => pieceCostOf(r, sizes));
    expect(pieces).toEqual([was, other]);
  });
});
