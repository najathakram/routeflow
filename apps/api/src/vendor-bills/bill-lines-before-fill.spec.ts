import { caseCostFromPieceCost, costPerSellingUnit } from "@routeflow/pricing";
import { beforeFill, billLinesTotal, totalAtPieceCost } from "./bill-lines-total";

describe("W-3069: the figure from before the form filled cents, for duplicate checks only", () => {
  it("rebuilds 9.9996 from a marked 10.00 for 12, at any quantity and after a pack change", () => {
    const line = { qty: 40, unitCost: 10, packSize: 24, filledPack: 12 };
    expect(beforeFill(line)).toEqual({ ...line, unitCost: 9.9996 });
  });

  it("is, for every filled line, the price master's form put in (200,000 random piece costs and packs)", () => {
    let seed = 7;
    const rand = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
    let moved = 0;
    for (let n = 0; n < 200_000; n++) {
      const pack = 2 + Math.floor(rand() * 143);
      const piece = Math.round(rand() * (n % 2 ? 5_000 : 2_000_000)) / 10_000;
      const master = Number(costPerSellingUnit(piece, pack).toFixed(4));
      const filled = caseCostFromPieceCost(piece, pack);
      if (filled === master) continue; // no mark, and nothing to rebuild
      moved++;
      const asked = beforeFill({ unitCost: filled, filledPack: pack });
      if (asked.unitCost !== master) throw new Error(`${piece} x ${pack}: ${asked.unitCost}`);
    }
    expect(moved).toBeGreaterThan(10_000);
  });

  it.each([0, -12, 1, 1.5, "abc", "", null, {}, [], 1e12, Number.MAX_VALUE, Infinity, NaN])(
    "ignores the odd mark %p",
    (filledPack) => {
      const line = { qty: 100, unitCost: 10, filledPack };
      expect(beforeFill(line)).toBe(line);
    },
  );

  it("never changes what is owed", () => {
    const items = [{ qty: 100, unitCost: 10, filledPack: 12 }];
    expect(billLinesTotal(items)).toBe(1000);
  });

  it("works a saved bill's other total out from its lines, keeping tax", () => {
    const items = [
      { qty: 100, unitCost: 10, packSize: 12 },
      { qty: 3, unitCost: 2.5, packSize: null },
    ];
    expect(totalAtPieceCost({ totalOwed: 1090, items })).toBe(1089.96);
    expect(totalAtPieceCost({ totalOwed: 1000 })).toBe(1000);
  });

  it("R-4659 fault 4: the old figure of four case lines, not a cent short", () => {
    const items = [
      { qty: 10, unitCost: 54.33, packSize: 6 },
      { qty: 333, unitCost: 27.62, packSize: 48 },
      { qty: 3, unitCost: 11.0448, packSize: 144 },
      { qty: 3, unitCost: 53.51, packSize: 96 },
    ];
    const asTheOldFormFilled = items.map((l) => ({
      ...l,
      unitCost: Number(
        costPerSellingUnit(Number((l.unitCost / l.packSize).toFixed(4)), l.packSize).toFixed(4),
      ),
    }));
    expect(billLinesTotal(asTheOldFormFilled)).toBe(9934.16);
    expect(totalAtPieceCost({ totalOwed: billLinesTotal(items), items })).toBe(9934.16);
  });
});
