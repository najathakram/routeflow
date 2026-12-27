import { loadUnitChanges } from "./line-unit-change";

/** W-3151: which stored rows of a sent sale count as sold by something else. Anything absent gets the old answer. */
describe("loadUnitChanges", () => {
  const rows = [{ id: "r", orderItemId: "o", productId: "p", unitLabel: "Case" }];
  const db = {
    productUnit: {
      findMany: async () => [{ productId: "p", label: "Box", factorToBase: 6, price: 13 }],
    },
    product: { findMany: async () => [{ id: "p", unit: "ea", pricePerUnit: 2 }] },
  };
  const read = async (it: object, stored = rows) => [...(await loadUnitChanges(db, stored, [it]))];

  it("a level is sized from the server's ladder; a blank unit is back on the pack", async () => {
    expect(await read({ id: "r", unitLabel: "box" })).toEqual([["r", 6]]);
    expect(await read({ id: "r", unitLabel: "" })).toEqual([["r", null]]);
    expect(await read({ id: "r", unitLabel: null })).toEqual([["r", null]]);
  });

  it.each<[string, object]>([
    ["no unit said", { id: "r" }],
    ["the same unit, other case", { id: "r", unitLabel: "CASE" }],
    ["another product", { id: "r", productId: "q", unitLabel: "Box" }],
    ["a unit the product has not", { id: "r", unitLabel: "Pallet" }],
    ["the piece by name", { id: "r", unitLabel: "Piece" }],
    ["a new line", { unitLabel: "Box" }],
  ])("%s: nothing", async (_n, it) => {
    expect(await read(it)).toEqual([]);
  });

  it("a row with no order line: nothing", async () => {
    const loose = [{ ...rows[0], orderItemId: "" }];
    expect(await read({ id: "r", unitLabel: "Box" }, loose)).toEqual([]);
  });
});
