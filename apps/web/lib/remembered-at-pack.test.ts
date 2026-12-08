import { rememberedAtPack } from "./remembered-at-pack";

// W-1871: the order screen starts from the price the server will book.
describe("rememberedAtPack", () => {
  const history = { p1: { stickyPrice: 50, lastUnitsPerBox: 12 } };

  it("a known pack mismatch is not remembered", () => {
    expect(rememberedAtPack(history, [], "p1", 24)).toBeUndefined();
  });
  it("same pack is remembered", () => {
    expect(rememberedAtPack(history, [], "p1", 12)).toBe(50);
  });
  it("no pack given reads the product's own line", () => {
    expect(rememberedAtPack(history, [{ productId: "p1", unitsPerBox: 24 }], "p1")).toBeUndefined();
    expect(rememberedAtPack(history, [{ productId: "p1", unitsPerBox: 12 }], "p1")).toBe(50);
  });
  it("neutral: unknown pack, or a null row pack, reads as before", () => {
    expect(rememberedAtPack(history, [], "p1")).toBe(50);
    expect(rememberedAtPack({ p1: { stickyPrice: 50, lastUnitsPerBox: null } }, [], "p1", 24)).toBe(
      50,
    );
  });
});
