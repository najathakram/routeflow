import { reductionLinesOf } from "./correction-plan";

/** W-1722 (IF-2f PR A): display rows for what a below-paid cut removes, in the stored line's own unit. */
describe("reductionLinesOf (W-1722)", () => {
  const stored = [
    { id: "r1", productId: "p1", description: "acme widget", qty: 10 },
    { id: "r2", productId: "p2", description: "acme gadget", qty: 4 },
    { id: "r3", productId: "p3", description: "acme bolt", qty: 6 },
    // a box-split line: 2 boxes of 12 = 24 pieces, qty stored in PIECES
    {
      id: "r4",
      productId: "p4",
      description: "acme 12-pack",
      qty: 24,
      boxes: 2,
      pieces: 0,
      unitsPerBox: 12,
    },
    // a free-text line whose product is gone
    { id: "r5", productId: null, description: "acme custom job", qty: 3 },
  ];
  const plain = { boxes: null, pieces: null, unitsPerBox: null };

  it("a cut line and a dropped line list the quantity removed with their own line id; raised, new and unchanged list nothing", () => {
    const rows = reductionLinesOf(stored.slice(0, 3), [
      { rowId: "r1", productId: "p1", qty: 8 }, // cut by 2
      { rowId: "r3", productId: "p3", qty: 9 }, // raised
      { rowId: null, productId: "p9", description: "acme new", qty: 3 }, // new
      // r2 dropped (4 removed)
    ]);
    expect(rows).toEqual([
      { sourceLineId: "r1", productId: "p1", description: "acme widget", qty: 2, ...plain },
      { sourceLineId: "r2", productId: "p2", description: "acme gadget", qty: 4, ...plain },
    ]);
  });

  it("boxed line: cutting 1 box of a 12-pack reads as 1 box / 0 pieces (12 pieces), never 12 boxes", () => {
    const rows = reductionLinesOf(stored, [{ rowId: "r4", productId: "p4", qty: 12 }]);
    expect(rows.filter((r) => r.sourceLineId === "r4")).toEqual([
      {
        sourceLineId: "r4",
        productId: "p4",
        description: "acme 12-pack",
        qty: 12,
        boxes: 1,
        pieces: 0,
        unitsPerBox: 12,
      },
    ]);
  });

  it("boxed line: cutting 2 boxes 5 pieces from 3 boxes splits by the line's own pack", () => {
    const rows = reductionLinesOf(
      [
        {
          id: "b",
          productId: "p",
          description: "d",
          qty: 36,
          boxes: 3,
          pieces: 0,
          unitsPerBox: 12,
        },
      ],
      [{ rowId: "b", productId: "p", qty: 7 }],
    );
    expect(rows).toEqual([
      expect.objectContaining({ qty: 29, boxes: 2, pieces: 5, unitsPerBox: 12 }),
    ]);
  });

  it("a boxed line stored without a split keeps its stored unit (boxes) and invents no split", () => {
    const rows = reductionLinesOf(
      [{ id: "b", productId: "p", description: "d", qty: 5, unitsPerBox: 12 }],
      [{ rowId: "b", productId: "p", qty: 3 }],
    );
    expect(rows).toEqual([
      expect.objectContaining({ qty: 2, boxes: null, pieces: null, unitsPerBox: 12 }),
    ]);
  });

  it("a line whose product is gone keeps its description and a null product", () => {
    const rows = reductionLinesOf(stored, [{ rowId: "r5", productId: null, qty: 1 }]);
    expect(rows.filter((r) => r.sourceLineId === "r5")).toEqual([
      expect.objectContaining({ productId: null, description: "acme custom job", qty: 2 }),
    ]);
  });

  it("rounds the cut to the column's 3 places (1.1 to 0.8 is 0.3, never 0.30000000000000004)", () => {
    const rows = reductionLinesOf(
      [{ id: "f", productId: "p", description: "d", qty: 1.1 }],
      [{ rowId: "f", productId: "p", qty: 0.8 }],
    );
    expect(rows[0].qty).toBe(0.3);
  });

  it("a price-only change moves no quantity, so no rows", () => {
    expect(
      reductionLinesOf(
        stored,
        stored.map((r) => ({ rowId: r.id, qty: Number(r.qty) })),
      ),
    ).toEqual([]);
  });

  it("W-1722: rounds with round3 (a 0.5005 cut reads 0.501), not the inline float round that gave 0.5", () => {
    const rows = reductionLinesOf(
      [{ id: "f", productId: "p", description: "d", qty: 0.5005 }],
      [{ rowId: "f", productId: "p", qty: 0 }],
    );
    expect(rows[0].qty).toBe(0.501);
  });

  it("W-1722: a line with no stored pack (null or 1 per box) has null boxes and pieces, so it is labelled in pieces downstream", () => {
    const rows = reductionLinesOf(
      [
        { id: "a", productId: "p", description: "acme bolt", qty: 6 },
        { id: "b", productId: "q", description: "acme nut", qty: 6, unitsPerBox: 1 },
      ],
      [
        { rowId: "a", productId: "p", qty: 3 },
        { rowId: "b", productId: "q", qty: 3 },
      ],
    );
    expect(rows.map((r) => [r.boxes, r.pieces])).toEqual([
      [null, null],
      [null, null],
    ]);
  });
});
