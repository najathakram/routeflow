import { packOf, rememberedAtPack } from "./remembered-at-pack";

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

  describe("rememberedAtPack: a product now sold loose, and a legacy pack of 0 (W-1871)", () => {
    const history = { p1: { stickyPrice: 50, lastUnitsPerBox: 12 } };

    it("a line with no pack (a loose product's line) vs a row sold at pack 12 is a conflict", () => {
      expect(rememberedAtPack(history, [{ productId: "p1", unitsPerBox: undefined }], "p1")).toBe(
        undefined,
      );
    });
    it("an explicit loose pack (null) vs pack 12 is a conflict; loose vs a null row is not", () => {
      expect(rememberedAtPack(history, [], "p1", null)).toBeUndefined();
      expect(
        rememberedAtPack({ p1: { stickyPrice: 50, lastUnitsPerBox: null } }, [], "p1", null),
      ).toBe(50);
    });
    it("packOf reads the product the way the server does: null loose, 0 unknown", () => {
      expect(packOf(null)).toBeNull();
      expect(packOf(undefined)).toBeNull();
      expect(packOf("24")).toBe(24);
      expect(rememberedAtPack(history, [], "p1", packOf(0))).toBe(50); // 0 = unknown: as stickyFor(row 12, 0)
    });
  });
});
