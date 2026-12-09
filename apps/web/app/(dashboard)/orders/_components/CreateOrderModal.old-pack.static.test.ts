import { readFileSync } from "fs";
import { join } from "path";

// W-1871: the start passes the product's pack and the row's pack, and the remembered reader goes through rememberedAtPack.
const src = readFileSync(join(__dirname, "CreateOrderModal.tsx"), "utf8");

describe("CreateOrderModal: the start passes the pack (W-1871)", () => {
  it("lastGivenStart gets the row pack and the product pack", () => {
    expect(src).toMatch(
      /rowUnitsPerBox: priceHistory\?\.\[product\.id as string\]\?\.lastUnitsPerBox/,
    );
    expect(src).toMatch(/productUnitsPerBox: packOf\(product\.unitsPerBox\)/);
  });
  it("the remembered reader is rememberedAtPack, with the new product's pack at the add site", () => {
    expect(src).toMatch(/rememberedAtPack\(priceHistory, lineItems, productId, pack\)/);
    expect(src).toMatch(/remembered: rememberedOf\(product\.id, packOf\(product\.unitsPerBox\)\)/);
  });
});
