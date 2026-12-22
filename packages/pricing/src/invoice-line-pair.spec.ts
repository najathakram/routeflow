import { candidatesOf, pairOf, samePack } from "./invoice-line-pair";

// B1659: the one pairing rule, now in the package. Dummy ids only; the api's plan spec still pins it through its re-export.
const order = [
  { id: "a", productId: "P" },
  { id: "b", productId: "Q" },
  { id: "c", productId: "Q" },
  { id: "d", productId: null, name: "Delivery help" },
];
const live = new Set(order.map((o) => o.id));

describe("invoiceLinePair", () => {
  it("a live link wins, then one product, then one custom name", () => {
    expect(pairOf({ orderItemId: "b", productId: "P" }, order, live)).toEqual({
      id: "b",
      ambiguous: false,
    });
    expect(pairOf({ productId: "P" }, order, live)).toEqual({ id: "a", ambiguous: false });
    expect(pairOf({ description: "Delivery help" }, order, live)).toEqual({
      id: "d",
      ambiguous: false,
    });
  });

  it("a dead link falls back; two hits are ambiguous; none or NSF pair nothing", () => {
    expect(pairOf({ orderItemId: "gone", productId: "P" }, order, live).id).toBe("a");
    expect(pairOf({ productId: "Q" }, order, live)).toEqual({ id: null, ambiguous: true });
    expect(pairOf({ productId: "none" }, order, live)).toEqual({ id: null, ambiguous: false });
    expect(pairOf({ productId: "P", nsf: true }, order, live)).toEqual({
      id: null,
      ambiguous: false,
    });
  });

  it("candidatesOf names every live line the unlinked line could be", () => {
    expect(candidatesOf({ productId: "Q" }, order).map((o) => o.id)).toEqual(["b", "c"]);
    expect(candidatesOf({ description: "Delivery help" }, order).map((o) => o.id)).toEqual(["d"]);
    expect(candidatesOf({ productId: "none" }, order)).toEqual([]);
  });

  it("W-2743: names compare without capitals and outer spaces", () => {
    expect(candidatesOf({ description: " delivery HELP " }, order).map((o) => o.id)).toEqual(["d"]);
  });

  it("samePack lets a missing pack agree with anything", () => {
    expect(samePack(null, 12)).toBe(true);
    expect(samePack(12, 12)).toBe(true);
    expect(samePack(6, 12)).toBe(false);
  });
});
