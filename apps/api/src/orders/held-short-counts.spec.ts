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
});
