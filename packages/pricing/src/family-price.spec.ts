import { familyPriceOffer, familySizeKey, type FamilyPriceLine } from "./family-price";

/** W-3138: one price for all flavors of a family, asked once. */
const line = (key: string, price: number, o: Partial<FamilyPriceLine> = {}): FamilyPriceLine => ({
  key,
  productId: key,
  family: "cola",
  size: "p:box:10",
  price,
  typed: false,
  special: false,
  ...o,
});
const typed = (key: string, price: number, o: Partial<FamilyPriceLine> = {}) =>
  line(key, price, { typed: true, ...o });

describe("familyPriceOffer", () => {
  it("offers the other flavors at the typed price", () => {
    const lines = [typed("a", 12), line("b", 12.5), line("c", 12.5)];
    expect(familyPriceOffer(lines, { key: "a", before: 12.5 })).toMatchObject({
      target: 12,
      movers: ["b", "c"],
      byLine: false,
      min: 12.5,
      max: 12.5,
      stayers: [],
    });
  });

  it("moves a line at the old price and an untyped non-special one, and names the special", () => {
    const lines = [typed("a", 12), line("b", 13), line("c", 9, { special: true })];
    const o = familyPriceOffer(lines, { key: "a", before: 12.5 })!;
    expect(o.movers).toEqual(["b"]);
    expect(o.stayers.map((l) => l.key)).toEqual(["c"]);
  });

  it("leaves a price typed by hand elsewhere, unless it is the old price", () => {
    const lines = [typed("a", 11), typed("b", 12), typed("c", 10)];
    expect(familyPriceOffer(lines, { key: "a", before: 12 })!.movers).toEqual(["b"]);
  });

  it("a line added while a question is open: its price and its old price stay in force", () => {
    const kept = (key: string, price: number) => line(key, price, { special: true });
    const lines = [typed("a", 12), typed("t", 11), kept("b", 13), kept("c", 9), line("new", 14)];
    const added = { key: "new", before: null };
    expect(familyPriceOffer(lines, added)).toBeNull(); // a tie
    const o = familyPriceOffer(lines, { ...added, open: { key: "a", before: 13 } })!;
    expect(o).toMatchObject({ target: 12, movers: ["b", "new"] });
    expect(o.stayers.map((l) => l.key)).toEqual(["t", "c"]);
    const other = [...lines, line("chip", 3, { family: "chips" })];
    const chip = { key: "chip", before: null, open: { key: "a", before: 13 } };
    expect(familyPriceOffer(other, chip)).toBeNull();
  });

  it("never moves another size, another family, an unknown one, a locked or a $0.00 line", () => {
    const lines = [
      typed("a", 12),
      line("b", 25, { size: "p:box:20" }),
      line("c", 13, { family: "chips" }),
      line("d", 13, { family: undefined }),
      line("e", 13, { size: undefined }),
      line("f", 13, { locked: true }),
      line("g", 0),
    ];
    expect(familyPriceOffer(lines, { key: "a", before: 13 })).toBeNull();
    const o = familyPriceOffer([...lines, line("h", 13)], { key: "a", before: 13 })!;
    expect(o.movers).toEqual(["h"]);
    expect(o.otherSizes.map((l) => l.key)).toEqual(["b"]);
  });

  it("no offer at T 0, with nothing to move, or without the changed line", () => {
    expect(familyPriceOffer([typed("a", 0), line("b", 13)], { key: "a", before: 13 })).toBeNull();
    expect(familyPriceOffer([typed("a", 12), line("b", 12)], { key: "a", before: 13 })).toBeNull();
    expect(familyPriceOffer([line("b", 13)], { key: "a", before: 13 })).toBeNull();
  });

  it("after adding, takes the price most typed flavors hold: one is enough, a tie is nothing", () => {
    const added = { key: "n", before: null };
    expect(familyPriceOffer([typed("a", 12), line("n", 13)], added)).toMatchObject({
      target: 12,
      movers: ["n"],
    });
    const many = [typed("a", 12), typed("b", 12), typed("c", 11), line("n", 13)];
    expect(familyPriceOffer(many, added)!.target).toBe(12);
    const tie = [typed("a", 12), typed("b", 12), typed("c", 11), typed("d", 11), line("n", 13)];
    expect(familyPriceOffer(tie, added)).toBeNull();
    // two rows of one flavor are one flavor
    const rows = [
      typed("a", 12),
      typed("a2", 12, { productId: "a" }),
      typed("c", 11),
      line("n", 13),
    ];
    expect(familyPriceOffer(rows, added)).toBeNull();
  });

  it("counts lines, not flavors, when two movers (or a mover and the changed line) share one", () => {
    const lines = [typed("a", 12), line("a2", 13, { productId: "a" })];
    expect(familyPriceOffer(lines, { key: "a", before: 13 })!.byLine).toBe(true);
  });
});

describe("a price typed on a line that holds no size (its product's box size may have changed)", () => {
  const lime = typed("lime", 12, { unsized: true, list: 13 });
  const added = { key: "kiwi", before: null, open: { key: "lime", before: 13 } };

  it("is not offered to a flavor added at another list price", () => {
    expect(familyPriceOffer([lime, line("kiwi", 26, { list: 26 })], added)).toBeNull();
  });

  it("still moves a saved line at the old price, and names the added one", () => {
    const saved = line("mango", 13, { unsized: true, list: 13, special: true });
    const o = familyPriceOffer([lime, saved, line("kiwi", 26, { list: 26 })], added)!;
    expect(o.movers).toEqual(["mango"]);
    expect(o.stayers.map((l) => l.key)).toEqual(["kiwi"]);
  });

  it("moves an added flavor at the same list price, and any one when the typed line holds its size", () => {
    const same = [lime, line("kiwi", 13, { list: 13 })];
    expect(familyPriceOffer(same, added)!.movers).toEqual(["kiwi"]);
    const sized = [{ ...lime, unsized: false }, line("kiwi", 14, { list: 14 })];
    expect(familyPriceOffer(sized, added)!.movers).toEqual(["kiwi"]);
  });
});

describe("familySizeKey", () => {
  it("a unit line needs its label and factor; a pack line its own or its product's pack", () => {
    expect(familySizeKey({ unitLabel: "Case", unitFactor: 40 })).not.toBe(
      familySizeKey({ unitLabel: "Case", unitFactor: 20 }),
    );
    expect(familySizeKey({ unitLabel: "Case" })).toBeUndefined();
    expect(familySizeKey({ unit: "Box", productUnitsPerBox: 10 })).toBe(
      familySizeKey({ unit: "box", unitsPerBox: 10 }),
    );
    expect(familySizeKey({ unit: "Box", unitsPerBox: 10 })).not.toBe(
      familySizeKey({ unit: "Box", unitsPerBox: 20 }),
    );
  });
});

it("no offer from a changed line that is itself locked", () => {
  const l = (key: string, price: number, locked?: boolean) => ({
    key,
    productId: key,
    family: "f",
    size: "s",
    price,
    typed: false,
    special: false,
    locked,
  });
  expect(familyPriceOffer([l("a", 12, true), l("b", 13)], { key: "a", before: 13 })).toBeNull();
});
