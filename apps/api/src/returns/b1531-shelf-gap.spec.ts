/**
 * B1531: the one shelf gap (`shelfGapByProduct`) the return caps and the never-billed freeze read, and the freeze's `offLine`
 * pool. Pure: no DB. The real-Postgres cases are in `b1531-shelf-basis.db.spec.ts`.
 */
import { freezeNeverBilled } from "./never-billed-split";
import { shelfGapByProduct, shelfPiecesOf } from "./returns-pieces.util";
import type { ProductPackBasis } from "./returns-restock-pieces";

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

  it("has no entry without SALE rows (no stock truth) or without a live line", () => {
    const gaps = shelfGapByProduct(
      [line("A", "p", 0), line("B", "q", 2, "CANCELLED")],
      new Map([["q", 5]]),
      bases([
        ["p", { factor: 1 }],
        ["q", { factor: 1 }],
      ]),
    );
    expect(gaps.size).toBe(0);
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
