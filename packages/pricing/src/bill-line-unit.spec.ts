import { billLineLocked, billLinePieceView, billLineUnit } from "./bill-line-unit";
import { linePack } from "./pricing";

describe("billLineUnit (SA-1207 S2b spec 4)", () => {
  it.each([
    [{ packSize: 24 }, "case", 24, null],
    [{ packSize: 24, unitLabel: null }, "case", 24, null],
    [{ packSize: 7, unitLabel: "7 Pieces" }, "lot", 7, "7 Pieces"],
    [{ packSize: null, unitLabel: "1 Piece" }, "piece", 1, "1 Piece"],
    [{ packSize: 1, unitLabel: "1 Piece" }, "piece", 1, "1 Piece"],
    [{ packSize: null }, "unstated", 1, null],
    [{ packSize: 0 }, "unstated", 1, null],
    [{ packSize: 1 }, "unstated", 1, null],
    [{ packSize: 12, unitLabel: "  " }, "case", 12, null],
    [{ packSize: "6", unitLabel: "6 Pieces" }, "lot", 6, "6 Pieces"],
  ])("%j is a %s of %d", (item, kind, factor, label) => {
    expect(billLineUnit(item)).toMatchObject({ kind, factor, label });
  });

  it("a stated piece is stated, never unknown", () => {
    expect(billLineUnit({ unitLabel: "1 Piece" }).stated).toBe(true);
    expect(billLineUnit({ packSize: 1 }).stated).toBe(false);
  });

  it("only a lot or a group child is locked", () => {
    expect(billLineLocked({ packSize: 7, unitLabel: "7 Pieces" })).toBe(true);
    expect(billLineLocked({ packSize: 6, unitLabel: null, familyGroupId: "g" })).toBe(true);
    expect(billLineLocked({ packSize: 6 })).toBe(false);
    expect(billLineLocked({ unitLabel: "1 Piece" })).toBe(false);
  });

  it("linePack reads through it: a stated lot's own pack wins over the live pack", () => {
    expect(linePack({ packSize: 7, unitLabel: "7 Pieces" }, 24)).toBe(7);
    expect(linePack({ packSize: null }, 24)).toBe(24);
    expect(linePack({ packSize: 1 }, 24)).toBe(24);
  });
});

describe("billLinePieceView (W-2213 P1)", () => {
  it("uses the line's own size, never the product's box", () => {
    // The product sells in boxes of 5; this supplier billed a case of 12.
    expect(billLinePieceView({ qty: 10, unitCost: 50, packSize: 12 })).toEqual({
      kind: "case",
      factor: 12,
      pieces: 120,
      pieceCost: 4.1667,
      lineTotal: 500,
    });
  });

  it("a piece line and an unstated line are one piece each", () => {
    expect(billLinePieceView({ qty: 10, unitCost: 50, unitLabel: "Piece" })).toMatchObject({
      kind: "piece",
      pieces: 10,
      pieceCost: 50,
      lineTotal: 500,
    });
    expect(billLinePieceView({ qty: 3, unitCost: 2.5, packSize: null })).toMatchObject({
      kind: "unstated",
      pieces: 3,
      pieceCost: 2.5,
      lineTotal: 7.5,
    });
  });

  it("pieces carry no float noise, and bad input is 0 like roundMoney", () => {
    expect(billLinePieceView({ qty: 0.1, unitCost: 1, packSize: 3 }).pieces).toBe(0.3);
    expect(billLinePieceView({ qty: "abc", unitCost: 5, packSize: 2 })).toMatchObject({
      pieces: 0,
      pieceCost: 2.5,
      lineTotal: 0,
    });
    expect(billLinePieceView({ qty: NaN, unitCost: "x", packSize: 2 })).toMatchObject({
      pieces: 0,
      pieceCost: 0,
      lineTotal: 0,
    });
  });

  it("a lot converts at its own pack, and the total stays as typed (cents rounded)", () => {
    expect(
      billLinePieceView({ qty: "2", unitCost: "33.335", packSize: 7, unitLabel: "7 Pieces" }),
    ).toMatchObject({ kind: "lot", factor: 7, pieces: 14, pieceCost: 4.7621, lineTotal: 66.67 });
  });
});
