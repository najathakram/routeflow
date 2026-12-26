import { maxLineCount, storedUnitSplit, unitLineCount } from "./unit-line-count";
import { BUYER_LINE_QTY_MAX } from "./unit-price-limit";

/**
 * #2276 / SA-388: the ONE count rule for a stored unit line, shared by web (orders/[id]) and mobile
 * (edit-items-draft, buyer edit-items). Fixtures are SERVER-SHAPED: `qty` is base pieces
 * (count x unitsPerBox), `boxes` is the count when the server wrote one, `unitsPerBox` is the line's
 * snapshot factor. `null` = LOCKED (no safe count; the caller refuses edits, never guesses).
 */
describe("unitLineCount (SA-388, #2276)", () => {
  it.each([
    // boxes is the count when it is a positive integer
    ["boxes 3 of 12", { qty: 36, boxes: 3, unitsPerBox: 12 }, 3],
    ["boxes wins over qty", { qty: 99, boxes: 3, unitsPerBox: 12 }, 3],
    // else qty / factor when qty is a positive whole multiple of an integer factor >= 1
    ["boxes 0, qty 36 of 12", { qty: 36, boxes: 0, unitsPerBox: 12 }, 3],
    ["boxes null, qty 36 of 12", { qty: 36, boxes: null, unitsPerBox: 12 }, 3],
    ['"Each" factor 1', { qty: 4, boxes: null, unitsPerBox: 1 }, 4],
    [
      "a fractional boxes falls through to qty / factor",
      { qty: 36, boxes: 2.5, unitsPerBox: 12 },
      3,
    ],
    ["a negative boxes falls through to qty / factor", { qty: 36, boxes: -3, unitsPerBox: 12 }, 3],
    ["Decimal-as-string values (web JSON)", { qty: "36", boxes: "0", unitsPerBox: "12" }, 3],
    // LOCKED
    ["qty not a whole multiple", { qty: 40, boxes: 0, unitsPerBox: 12 }, null],
    ["qty 0", { qty: 0, boxes: 0, unitsPerBox: 12 }, null],
    ["qty 0, boxes null", { qty: 0, boxes: null, unitsPerBox: 12 }, null],
    ["a negative qty", { qty: -24, boxes: null, unitsPerBox: 12 }, null],
    ["a fractional qty", { qty: 36.5, boxes: null, unitsPerBox: 1 }, null],
    ["a fractional factor", { qty: 36, boxes: null, unitsPerBox: 1.5 }, null],
    ["a negative factor", { qty: 36, boxes: null, unitsPerBox: -12 }, null],
    ["a zero factor", { qty: 36, boxes: null, unitsPerBox: 0 }, null],
    ["no factor", { qty: 36, boxes: null, unitsPerBox: null }, null],
    ["no factor field at all", { qty: 36 }, null],
    ["a non-numeric factor", { qty: 36, boxes: null, unitsPerBox: "abc" }, null],
  ] as const)("%s", (_label, line, expected) => {
    expect(unitLineCount(line)).toBe(expected);
  });
});

describe("storedUnitSplit at a count of 0 (W-2871)", () => {
  const ZERO = { unitLabel: "Case", qty: 8, boxes: 0, pieces: 8, unitsPerBox: 12 };

  it("0 Cases + 8 pcs keeps its pieces at its count of 0, and at no other count", () => {
    const at = (qty: unknown) => storedUnitSplit({ unitLabel: "Case", qty }, ZERO);
    expect(at(0)).toEqual({ qty: 8, boxes: 0, pieces: 8 });
    expect(at(1)).toBeNull();
    expect(at(undefined)).toBeNull();
  });

  it("a line that is truly 0 has nothing to keep", () => {
    const line = { unitLabel: "Case", qty: 0 };
    expect(storedUnitSplit(line, { ...ZERO, qty: 0, pieces: 0 })).toBeNull();
  });
});

describe("storedUnitSplit (W-2801)", () => {
  const PART = { unitLabel: "Case", qty: 44, boxes: 3, pieces: 8, unitsPerBox: 12 };
  const KEPT = { qty: 44, boxes: 3, pieces: 8 };

  it.each([
    ["its own unit and count", { unitLabel: "Case", qty: 3 }, PART, KEPT],
    ["the unit in other letters, the count as text", { unitLabel: " case ", qty: "3" }, PART, KEPT],
    ["a stored quantity as text", { unitLabel: "Case", qty: 3 }, { ...PART, qty: "44.000" }, KEPT],
    ["a higher count", { unitLabel: "Case", qty: 4 }, PART, null],
    ["a lower count", { unitLabel: "Case", qty: 2 }, PART, null],
    ["the pieces sent as the count", { unitLabel: "Case", qty: 44 }, PART, null],
    ["no count", { unitLabel: "Case" }, PART, null],
    ["another unit", { unitLabel: "Each", qty: 3 }, PART, null],
    ["no unit", { qty: 3 }, PART, null],
    ["a stored line with no unit", { qty: 3 }, { ...PART, unitLabel: null }, null],
    ["no stored line", { unitLabel: "Case", qty: 3 }, null, null],
    [
      "whole Cases",
      { unitLabel: "Case", qty: 3 },
      { ...PART, qty: 36, pieces: 0 },
      null, // counted in whole units: the same 36 pieces
    ],
    [
      "5 Each",
      { unitLabel: "Each", qty: 5 },
      { unitLabel: "Each", qty: 5, boxes: null, pieces: null, unitsPerBox: 1 },
      null,
    ],
    [
      "loose pieces and no whole Case",
      { unitLabel: "Case", qty: 0 },
      { ...PART, qty: 8, boxes: 0 },
      { qty: 8, boxes: 0, pieces: 8 },
    ],
    ["a split that isn't its quantity", { unitLabel: "Case", qty: 3 }, { ...PART, qty: 40 }, null],
    ["no pack size", { unitLabel: "Case", qty: 3 }, { ...PART, unitsPerBox: null }, null],
  ])("%s", (_label, sent, stored, expected) => {
    expect(storedUnitSplit(sent, stored)).toEqual(expected);
  });
});

describe("maxLineCount (B1382)", () => {
  it("a 12-pack case line is bounded at 8,333 cases, so 8,334 would pass the cap in pieces", () => {
    expect(maxLineCount(BUYER_LINE_QTY_MAX, 12)).toBe(8333);
    expect(8333 * 12).toBeLessThanOrEqual(BUYER_LINE_QTY_MAX);
    expect(8334 * 12).toBeGreaterThan(BUYER_LINE_QTY_MAX);
  });

  it.each([null, undefined, 0, 1, -3, 2.5, "x"])("unitsPerBox %p returns the cap", (upb) => {
    expect(maxLineCount(BUYER_LINE_QTY_MAX, upb)).toBe(100_000);
  });

  it("the buyer cap is the server's 100,000", () => {
    expect(BUYER_LINE_QTY_MAX).toBe(100_000);
  });
});
