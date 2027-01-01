import { linesAsStored, priceReadingOf } from "./price-reading";

/** W-3898 PR 2a: what a save's prices are read as. The writes are in order-templates/piece-count-lines.db.spec.ts. */
describe("priceReadingOf", () => {
  const read = (o: {
    from?: number | null;
    to?: number | null;
    answer?: "box" | "piece";
    family?: boolean;
    recipe?: boolean;
    override?: boolean;
  }) =>
    priceReadingOf(
      { recipe: { findFirst: async () => (o.recipe ? { id: "r" } : null) } },
      { id: "p", tenantId: "t", familyPriceOverride: o.override },
      { from: o.from, to: o.to },
      o.answer,
      !!o.family,
    );

  it.each([
    ["the size is not in the save", { from: 24, to: undefined, answer: "piece" }, undefined],
    ["the size stays", { from: 24, to: 24, answer: "piece" }, undefined],
    ["none and 1 are the same size", { from: null, to: 1, answer: "piece" }, undefined],
    ["no answer", { from: null, to: 24 }, "box"],
    ["for a box", { from: null, to: 24, answer: "box" }, "box"],
    ["for one piece", { from: null, to: 24, answer: "piece" }, "piece"],
    ["the size is removed", { from: 24, to: null, answer: "piece" }, "piece"],
    ["a family price, no recipe", { to: 24, answer: "piece", family: true }, "piece"],
    ["a family price on recipes", { to: 24, answer: "piece", family: true, recipe: true }, "box"],
    [
      "a recipe with its own price",
      { to: 24, answer: "piece", family: true, recipe: true, override: true },
      "piece",
    ],
  ] as const)("%s", async (_name, facts, reading) => {
    await expect(read(facts)).resolves.toBe(reading);
  });
});

describe("linesAsStored", () => {
  type Line = { id: string; productId: string | null; qty: number; suspendedAt: Date | null };
  const loaded: Line[] = [
    { id: "a", productId: "p", qty: 10, suspendedAt: null },
    { id: "b", productId: null, qty: 1, suspendedAt: null },
  ];
  it("takes the list as it is stored now, also when it was saved again with the product twice", () => {
    const now = [
      { id: "x", productId: "p", qty: 240, suspendedAt: null },
      { id: "y", productId: "p", qty: 10, suspendedAt: null },
      { id: "z", productId: null, qty: 1, suspendedAt: null },
    ];
    expect(linesAsStored(loaded, now)).toEqual(now);
  });
  it("leaves out a product the run did not check and a suspended line; nothing left runs as loaded", () => {
    const added = { id: "n", productId: "new", qty: 1, suspendedAt: null };
    const held = { id: "h", productId: "p", qty: 1, suspendedAt: new Date(0) };
    expect(linesAsStored(loaded, [loaded[0], added, held])).toEqual([loaded[0]]);
    expect(linesAsStored(loaded, [added, held])).toEqual(loaded);
    expect(linesAsStored(loaded, [])).toEqual(loaded);
  });
});
