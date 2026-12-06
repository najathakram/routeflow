import { reductionLinesOf, stockEffectOf } from "./correction-plan";

/** W-1722 (IF-2f PR A): the credit memo's lines are the preview's own stock rows, cut side only. */
describe("reductionLinesOf (W-1722)", () => {
  const stored = [
    { id: "r1", productId: "p1", description: "acme widget", qty: 10 },
    { id: "r2", productId: "p2", description: "acme gadget", qty: 4 },
    { id: "r3", productId: "p3", description: "acme bolt", qty: 6 },
  ];

  it("a cut line and a dropped line give the quantity removed; a raised, new or unchanged line gives nothing", () => {
    const effect = stockEffectOf(stored, [
      { rowId: "r1", productId: "p1", qty: 8 }, // cut by 2
      { rowId: "r3", productId: "p3", qty: 9 }, // raised
      { rowId: null, productId: "p9", description: "acme new", qty: 3 }, // new
      // r2 dropped (4 removed)
    ]);
    expect(reductionLinesOf(effect)).toEqual([
      { productId: "p1", description: "acme widget", qty: 2 },
      { productId: "p2", description: "acme gadget", qty: 4 },
    ]);
  });

  it("reads quantities only: the same rows give the same lines whatever money the lines carry", () => {
    const effect = stockEffectOf(stored, [{ rowId: "r1", productId: "p1", qty: 5 }]);
    const withMoney = stockEffectOf(stored, [
      { rowId: "r1", productId: "p1", qty: 5, unitPrice: 99, discount: 7 } as never,
    ]);
    expect(reductionLinesOf(withMoney)).toEqual(reductionLinesOf(effect));
  });
});
