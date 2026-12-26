import { heldCountsAfter } from "./held-short-counts";
import { billedCountOf, heldShortCounts } from "./merge-idempotency";

/** W-2846: the pure half. The saves themselves are in held-short-counts.db.spec.ts. */
describe("W-2846 held counts", () => {
  const line = (id: string, qty: number, invoicedQty: number) => ({ id, qty, invoicedQty });
  const asWritten = (held: ReturnType<typeof heldShortCounts>) => held && [...held];

  it.each([
    ["one line billed short", [line("a", 48, 44), line("b", 2, 2)], [["a", 44]]],
    ["a refused line, billed 0", [line("a", 48, 0), line("b", 2, 2)], [["a", 0]]],
    ["every line billed in full", [line("a", 48, 48), line("b", 2, 2)], undefined],
    ["nothing billed yet", [line("a", 48, 0), line("b", 2, 0)], undefined],
    ["float noise is not short", [line("a", 0.8, 0.7 + 0.1), line("b", 2, 1)], [["b", 1]]],
  ])("%s", (_name, lines, held) => {
    expect(asWritten(heldShortCounts(lines))).toEqual(held);
  });

  it("a held line bills the smaller of its new count and its held one; every other line its new count", () => {
    const held = new Map([["a", 44]]);
    const bills = (id: string, qty: number) => billedCountOf({ id, qty }, held);
    expect([bills("a", 60), bills("a", 48), bills("a", 40)]).toEqual([44, 44, 40]);
    expect(bills("b", 3)).toBe(3);
    expect(billedCountOf({ id: "a", qty: 60 })).toBe(60);
  });

  it("a list that names no lines: two lines of one product pair by equal count, then in list order", async () => {
    const at = (id: string, qty: number, invoicedQty?: number) => ({
      ...{ id, productId: "p", qty, invoicedQty, name: null },
      ...{ boxes: null, pieces: null, unitsPerBox: null, product: null },
    });
    const before = [at("a", 24, 20), at("b", 48, 48)];
    const held = async (...now: Array<ReturnType<typeof at>>) => {
      const tx = { orderItem: { findMany: async () => now } } as never;
      const recreated = now.map(({ productId }) => ({ productId }));
      return [...(await heldCountsAfter(tx, "o", before, { recreated }))!.held];
    };
    expect(await held(at("x", 48), at("y", 24))).toEqual([["y", 20]]);
    expect(await held(at("x", 36), at("y", 12))).toEqual([["x", 20]]);
  });
});
