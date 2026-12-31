import { computeLineSubtotal, countsPieces, keptPieceMark, pieceCountSplit } from "./index";

/** W-3898: a stored standing order or recurring invoice line that counts pieces of a product that now has a box size. */
describe("a line that counts pieces", () => {
  it("is only the word Piece; no word, a box word or another unit is not", () => {
    expect(["Piece", "piece", " PIECE "].map((unitLabel) => countsPieces({ unitLabel }))).toEqual([
      true,
      true,
      true,
    ]);
    expect(
      [undefined, null, "", "Case", "Box", "each", "bottle"].map((unitLabel) =>
        countsPieces({ unitLabel }),
      ),
    ).toEqual([false, false, false, false, false, false, false]);
  });

  it.each([
    // [quantity, box size, boxes, pieces, amount at 12.00 a box]
    [10, 24, 0, 10, 5],
    [24, 24, 1, 0, 12],
    [30, 24, 1, 6, 15],
    [10, 12, 0, 10, 10],
    [1, 7, 0, 1, 1.71],
  ])("%d of a box of %d is %d boxes and %d pieces, %d", (qty, size, boxes, pieces, amount) => {
    const split = pieceCountSplit({ qty, unitLabel: "Piece" }, size);
    expect(split).toEqual({ boxes, pieces });
    expect(computeLineSubtotal({ unitPrice: 12, qty, ...split, unitsPerBox: size })).toBe(amount);
  });

  it("is null without the mark, without a box, and for a part of a piece", () => {
    const marked = { qty: 10, unitLabel: "Piece" };
    expect(pieceCountSplit({ qty: 10, unitLabel: null }, 24)).toBeNull();
    expect(pieceCountSplit({ qty: 10, unitLabel: "Case" }, 24)).toBeNull();
    for (const size of [null, undefined, 0, 1]) expect(pieceCountSplit(marked, size)).toBeNull();
    for (const qty of [2.5, 0, -1, "x"]) expect(pieceCountSplit({ ...marked, qty }, 24)).toBeNull();
  });

  it("an edit keeps the mark for the same product only", () => {
    const stored = [
      { productId: "a", unitLabel: "Piece" },
      { productId: "b", unitLabel: null },
      { productId: "c", unitLabel: "Case" },
      { productId: null, unitLabel: "Piece" },
    ];
    expect(["a", "b", "c", "d", null].map((id) => keptPieceMark(stored, id))).toEqual([
      { unitLabel: "Piece" },
      {},
      {},
      {},
      {},
    ]);
    expect(keptPieceMark(undefined, "a")).toEqual({});
  });
});
