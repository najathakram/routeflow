/**
 * #4943 R-1357 MAJOR: the INLINE take works in pieces end to end. Before this, `takeNeverBilledPieces` handed `freezeNeverBilled`
 * a fraction of a box, the freeze rounded it to three places in BOXES, and on some packs a whole-piece request froze a fraction of
 * a piece as never billed (pack 48: 4 pieces froze 3.984; pack 60: 2 pieces froze 1.98), so the rest of that piece got credited.
 */
import type { DeliveredBasis } from "../invoices/delivered-basis-by-line";
import { takeNeverBilledPieces, type NeverBilledGap } from "./never-billed-gap";

const basis = (rows: Record<string, number>): DeliveredBasis => ({
  hasMutations: Object.keys(rows).length > 0,
  byLineId: new Map(Object.entries(rows)),
});

/** One boxed line of `pack` pieces a box: 2 boxes left, 1 delivered and 1 invoiced, so 1 box (`pack` pieces) was never billed. */
function gapFor(pack: number): NeverBilledGap {
  return {
    lines: [{ id: "L", productId: "P", qty: 2, status: "DELIVERED" }],
    basis: basis({ L: 1 }),
    others: [],
    invoiced: { byLine: new Map([["L", 1]]), unattributed: new Map() },
    offLine: new Map(),
    packBases: new Map([["P", { factor: pack }]]),
    shelfFactor: new Map(),
    standardFrozen: [],
    inlinePieces: new Map(),
  };
}

describe("#4943 R-1357: never-billed pieces stay whole on every pack", () => {
  it("pack 48: a 4-piece request freezes 4 whole pieces, none credited", () => {
    const taken = takeNeverBilledPieces(gapFor(48), "P", 4);
    expect(taken).toBe(4); // head before the fix: 3.984
    expect(4 - taken).toBe(0); // credit drift: the pieces past the take are credited
  });

  it("pack 60: a 2-piece request freezes 2 whole pieces, none credited", () => {
    const taken = takeNeverBilledPieces(gapFor(60), "P", 2);
    expect(taken).toBe(2); // head before the fix: 1.98
    expect(2 - taken).toBe(0);
  });

  it("pack 60: a 20-piece request freezes 20 whole pieces", () => {
    expect(takeNeverBilledPieces(gapFor(60), "P", 20)).toBe(20); // head before the fix: 19.98
  });

  it("pack 48: after a take of 4, a request of 50 takes exactly the 44 left", () => {
    const gap = gapFor(48);
    expect(takeNeverBilledPieces(gap, "P", 4)).toBe(4);
    expect(takeNeverBilledPieces(gap, "P", 50)).toBe(44); // head before the fix: 44.016
    expect(gap.inlinePieces.get("P")).toBe(48);
  });

  for (const pack of [48, 60]) {
    it(`pack ${pack}: every k from 1 to ${pack - 1} freezes exactly k, and the rest of the box exactly ${pack} - k`, () => {
      const wrong: string[] = [];
      for (let k = 1; k < pack; k++) {
        const gap = gapFor(pack);
        const first = takeNeverBilledPieces(gap, "P", k);
        const second = takeNeverBilledPieces(gap, "P", pack); // asks for more than is left
        const third = takeNeverBilledPieces(gap, "P", 1); // the box is used up
        if (!Number.isInteger(first) || first !== k) wrong.push(`k=${k} first=${first}`);
        if (!Number.isInteger(second) || second !== pack - k) wrong.push(`k=${k} second=${second}`);
        if (third !== 0) wrong.push(`k=${k} third=${third}`);
        const stored = gap.inlinePieces.get("P");
        if (stored !== pack) wrong.push(`k=${k} stored=${stored}`);
      }
      expect(wrong).toEqual([]);
    });
  }

  it("packs 12, 24 and 100 stay clean (pins)", () => {
    for (const pack of [12, 24, 100]) {
      for (let k = 1; k < pack; k++) expect(takeNeverBilledPieces(gapFor(pack), "P", k)).toBe(k);
    }
  });

  it("never takes more than the gap holds, in whole pieces", () => {
    expect(takeNeverBilledPieces(gapFor(48), "P", 50)).toBe(48);
  });
});
