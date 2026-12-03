/**
 * B1531: the one shelf gap (`shelfGapByProduct`) the return caps and the never-billed freeze read, and the freeze's `offLine`
 * pool. Pure: no DB. The real-Postgres cases are in `b1531-shelf-basis.db.spec.ts`.
 */
import { freezeNeverBilled } from "./never-billed-split";
import { returnedPiecesByProduct, shelfGapByProduct, shelfPiecesOf } from "./returns-pieces.util";
import { orderPackBasis, packLinesOf, type ProductPackBasis } from "./returns-restock-pieces";

const bases = (entries: Array<[string, ProductPackBasis]>) => new Map(entries);
const line = (id: string, productId: string, qty: number, status = "DELIVERED") => ({
  id,
  productId,
  qty,
  status,
});

describe("B1531 shelfGapByProduct", () => {
  it("is booked out minus the product's live lines in pieces, across every line of one pack", () => {
    const gaps = shelfGapByProduct(
      [line("A", "p", 6), line("B", "p", 0), line("C", "p", 3, "CANCELLED")],
      new Map([["p", 10]]),
      bases([["p", { factor: 1 }]]),
    );
    expect(gaps.get("p")).toEqual({ pieces: 4, factor: 1 });
  });

  it("converts lines through the pack factor and never goes below 0", () => {
    const boxed = shelfGapByProduct(
      [line("A", "p", 1)],
      new Map([["p", 24]]),
      bases([["p", { factor: 12 }]]),
    );
    expect(boxed.get("p")).toEqual({ pieces: 12, factor: 12 });
    const over = shelfGapByProduct(
      [line("A", "p", 10)],
      new Map([["p", 6]]),
      bases([["p", { factor: 1 }]]),
    );
    expect(shelfPiecesOf(over, "p")).toBe(0);
  });

  it("is unresolved when the order booked the product out but no single pack converts its lines", () => {
    const gaps = shelfGapByProduct(
      [line("A", "p", 1), line("B", "q", 1)],
      new Map([
        ["p", 12],
        ["q", 12],
      ]),
      bases([
        ["p", { unknown: true, reason: "no source", singleUnit: true }],
        ["q", { mixed: true, factors: [1, 12] }],
      ]),
    );
    expect(gaps.get("p")).toMatchObject({ unresolved: true });
    expect(gaps.get("q")).toMatchObject({ unresolved: true });
    expect(shelfPiecesOf(gaps, "p")).toBe(0);
  });

  it("has no entry without SALE rows (no stock truth) or without any line", () => {
    const gaps = shelfGapByProduct(
      [line("A", "p", 0)],
      new Map([["r", 5]]),
      bases([["p", { factor: 1 }]]),
    );
    expect(gaps.size).toBe(0);
  });

  it("a product dropped from the draft (every line cancelled): all it booked out is the gap, in its proven pack", () => {
    const lines = [line("B", "q", 0, "CANCELLED")];
    expect(shelfGapByProduct(lines, new Map([["q", 10]]), bases([["q", { factor: 1 }]]))).toEqual(
      new Map([["q", { pieces: 10, factor: 1 }]]),
    );
    // no proven pack (a boxed line's split is cleared by the cancel): unresolved, never a guessed gap
    const none = shelfGapByProduct(lines, new Map([["q", 10]]), bases([["q", { noLines: true }]]));
    expect(none.get("q")).toMatchObject({ unresolved: true });
    expect(shelfPiecesOf(none, "q")).toBe(0);
  });
});

describe("B1531 the pack of a product dropped from the draft", () => {
  const packs = new Map<string, any>();
  it("reads live lines only while the product has one; else its cancelled lines", () => {
    const lines = [
      line("A", "p", 6),
      line("A0", "p", 0, "CANCELLED"),
      line("B", "q", 0, "CANCELLED"),
    ];
    expect(packLinesOf(lines).map((l) => l.id)).toEqual(["A", "B"]);
    expect(orderPackBasis(lines, packs, "q")).toEqual({ factor: 1 });
  });
  it("keeps noLines when the cancelled lines prove no pack (a boxed line, its split cleared)", () => {
    const lines = [line("B", "q", 0, "CANCELLED")];
    const unknown = new Map([["B", { unknown: true, reason: "no positive qty" }]]);
    expect(orderPackBasis(lines, unknown as any, "q")).toEqual({ noLines: true });
  });
});

describe("B1531b T9 returnedPiecesByProduct for a dropped product", () => {
  // a fake client that honours the one filter that matters here: the order lines' status
  const txOf = (lines: any[], items: any[]) => ({
    orderItem: {
      findMany: jest.fn(async (args: any) =>
        args?.where?.status?.not ? lines.filter((l) => l.status !== args.where.status.not) : lines,
      ),
    },
    invoiceItem: { findMany: jest.fn(async () => []) },
    return: { findMany: jest.fn(async () => [{ items }]) },
    returnItem: { findMany: jest.fn(async () => []) },
  });

  it("gives one answer with or without bases for a dropped product", async () => {
    const lines = [{ ...line("B", "q", 0, "CANCELLED"), product: { unitsPerBox: null } }];
    const tx = txOf(lines, [{ productId: "q", qty: 10 }]);
    const withBases = await returnedPiecesByProduct(tx, "o1", bases([["q", { factor: 1 }]]));
    expect(withBases.q).toEqual({ pieces: 10 });
    expect((await returnedPiecesByProduct(tx, "o1")).q).toEqual({ pieces: 10 }); // today: { unknown: true, ... }
  });
});

describe("B1531 freezeNeverBilled offLine", () => {
  const noEvidence = { hasMutations: false, byLineId: new Map<string, number>() };
  const kept = (byLine: Record<string, number>) => ({
    hasMutations: true,
    byLineId: new Map(Object.entries(byLine)),
  });

  it("adds the off-line gap once to the product pool, and to each line of the product", () => {
    const lines = [line("A", "p", 6), line("B", "p", 0)];
    const invoiced = { byLine: new Map([["A", 6]]), unattributed: new Map() };
    const pooled = freezeNeverBilled(
      [{ id: "i1", productId: "p", qty: 10 }],
      lines,
      kept({ A: 6 }),
      [],
      invoiced,
      new Map([["p", 4]]),
    );
    expect(pooled.get("i1")).toBe(4);
    const named = freezeNeverBilled(
      [{ id: "i1", productId: "p", qty: 4, sourceOrderItemId: "B" }],
      lines,
      kept({ A: 6 }),
      [],
      invoiced,
      new Map([["p", 4]]),
    );
    expect(named.get("i1")).toBe(4);
  });

  it("takes what another live return already froze off the gap", () => {
    const got = freezeNeverBilled(
      [{ id: "i2", productId: "p", qty: 4 }],
      [line("A", "p", 6)],
      kept({ A: 6 }),
      [{ productId: "p", neverBilledQty: 3 }],
      { byLine: new Map([["A", 6]]), unattributed: new Map() },
      new Map([["p", 4]]),
    );
    expect(got.get("i2")).toBe(1);
  });

  it("a product dropped from the draft (no live line) freezes its whole gap as never billed", () => {
    const got = freezeNeverBilled(
      [{ id: "i4", productId: "q", qty: 10 }],
      [line("B", "q", 0, "CANCELLED")],
      noEvidence,
      [],
      { byLine: new Map(), unattributed: new Map() },
      new Map([["q", 10]]),
    );
    expect(got.get("i4")).toBe(10);
  });

  it("without an off-line gap is today's split", () => {
    const got = freezeNeverBilled(
      [{ id: "i3", productId: "p", qty: 4 }],
      [line("A", "p", 6)],
      noEvidence,
      [],
      { byLine: new Map([["A", 6]]), unattributed: new Map() },
    );
    expect(got.get("i3")).toBe(0);
  });
});

/**
 * Merge with IF-1S PR 2 (#4784): a line now keeps what LEFT in `deliveredQty`, and the caps and `lineNeverBilled` read
 * `shippedQtyOf` (max(qty, deliveredQty)). The shelf gap is measured against that same figure, so the pieces a lowered line
 * still records are never added again as a gap.
 */
describe("B1531 x IF-1S PR 2: the gap never double-counts a line's delivered qty", () => {
  const lowered = { ...line("A", "p", 6), deliveredQty: 10 }; // billed down to 6, 10 left the shelf

  it("PIN-B1531-shipped: a lowered line that kept deliveredQty leaves no gap (booked 10, shipped 10)", () => {
    const gaps = shelfGapByProduct([lowered], new Map([["p", 10]]), bases([["p", { factor: 1 }]]));
    expect(gaps.get("p")).toEqual({ pieces: 0, factor: 1 }); // qty-based it was 4: a cap of 10 + 4 = 14
  });

  it("PIN-B1531-legacy: a line lowered before deliveredQty existed still has its gap", () => {
    const gaps = shelfGapByProduct(
      [line("A", "p", 6)],
      new Map([["p", 10]]),
      bases([["p", { factor: 1 }]]),
    );
    expect(gaps.get("p")).toEqual({ pieces: 4, factor: 1 });
  });

  it("PIN-B1531-freeze: the never-billed freeze takes the 4 unbilled pieces once, not 8", () => {
    const gaps = shelfGapByProduct([lowered], new Map([["p", 10]]), bases([["p", { factor: 1 }]]));
    const offLine = new Map<string, number>();
    for (const [productId, g] of gaps)
      if ("pieces" in g && g.pieces > 0) offLine.set(productId, g.pieces);
    const frozen = freezeNeverBilled(
      [{ id: "i1", productId: "p", qty: 10 }],
      [lowered],
      { hasMutations: true, byLineId: new Map([["A", 6]]) },
      [],
      { byLine: new Map([["A", 6]]), unattributed: new Map() },
      offLine,
    );
    expect(frozen.get("i1")).toBe(4);
  });
});
