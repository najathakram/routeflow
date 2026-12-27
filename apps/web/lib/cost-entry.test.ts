import {
  costFields,
  costReadings,
  costSizes,
  pieceCostOf,
  sizeMoved,
  typedFor,
  type CostEntry,
} from "./cost-entry";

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
    expect(costSizes({ unit: "each", unitsPerBox: 1 }, []).map((s) => s.ref)).toEqual(["base"]);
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

  const pallet = [{ id: "p", label: "Pallet", factorToBase: 144 }];
  it.each([
    // [what, typed for, sizes now, sent: null = asked first]
    ["a box, pack changed", { per: "pack", factor: 12 }, { pack: 24 }, null],
    ["a box, pack removed", { per: "pack", factor: 12 }, { pack: 1 }, null],
    ["a pallet, pack changed", { per: "p", factor: 144 }, { pack: 24 }, "p"],
    ["a pallet, pack removed", { per: "p", factor: 144 }, { pack: 1 }, "p"],
    ["a pallet, resized", { per: "p", factor: 144 }, { p: 100 }, null],
    ["a pallet, removed", { per: "p", factor: 144 }, { p: null }, null],
    ["a piece, pack changed", { per: "base", factor: 1 }, { pack: 24 }, "base"],
    ["a piece, pack removed", { per: "base", factor: 1 }, { pack: 1 }, "base"],
  ])("%s while the cost is typed: it keeps the size it was typed for", (_n, was, now, sent) => {
    const e: CostEntry = { figure: "47", ...was, now: now as CostEntry["now"] };
    const s = costSizes(cola, pallet, null, e.now);
    expect(sizeMoved(e, s)).toBe(sent === null);
    expect(pieceCostOf(e, s)).toBe(Math.round((47 / was.factor) * 1e4) / 1e4);
    if (sent) expect(costFields(e, s)).toMatchObject({ unitCost: 47, per: sent });
    else expect(pieceCostOf(costReadings(e, s)[0], s)).toBe(pieceCostOf(e, s));
  });

  it("a cost typed for one piece stays one when a pack is added", () => {
    const single = { unit: "each", unitsPerBox: null };
    const e = typedFor("3", costSizes(single, pallet)[0], undefined);
    const s = costSizes({ ...single, unitsPerBox: 12 }, pallet);
    expect(s.map((x) => x.ref)).toEqual(["pack", "p", "base"]);
    expect(costFields(e, s)).toEqual({ unitCost: 3, per: "base", expectedFactor: 1 });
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
    const pieces = costReadings({ ...e, ask: a }, sizes).map((r) => pieceCostOf(r, sizes));
    expect(pieces).toEqual([was, other]);
  });
});
