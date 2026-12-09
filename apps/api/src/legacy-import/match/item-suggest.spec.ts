import { UNIT_UNKNOWN_TEXT } from "@routeflow/types/api/legacy-item-review";
import { suggestKind, isExcluded } from "./item-kind";
import { suggestUnit, unitText } from "./item-unit";

describe("PR-12 unit (OD-3)", () => {
  it("an unconfirmed unit reads 'unit unknown' in every use", () => {
    expect(UNIT_UNKNOWN_TEXT).toBe("unit unknown");
    expect(unitText(null)).toBe("unit unknown");
    expect(unitText("  ")).toBe("unit unknown");
    expect(unitText("Case")).toBe("Case");
  });

  const product = { pricePerUnit: 24, unitsPerBox: 12, baseUnitLabel: null, packLabel: "Case" };

  it("a source price equal to the case price pre-fills the pack unit", () => {
    expect(suggestUnit({ sourcePrice: 24, product, boxed: false })).toBe("Case");
  });

  it("a source price equal to the case price over the pieces pre-fills the piece unit", () => {
    expect(suggestUnit({ sourcePrice: 2, product, boxed: false })).toBe("Piece");
  });

  it("no price match and a boxed line pre-fills the owner's default, cases", () => {
    expect(suggestUnit({ sourcePrice: 7.13, product, boxed: true })).toBe("Case");
  });

  it("no price match and not boxed pre-fills nothing", () => {
    expect(suggestUnit({ sourcePrice: 7.13, product, boxed: false })).toBeNull();
    expect(suggestUnit({ sourcePrice: 7.13, product: null, boxed: false })).toBeNull();
  });
});

describe("PR-12 kind (OD-4)", () => {
  it.each([
    ["Acme Freight", "SHIPPING"],
    ["Acme Fuel Surcharge", "SHIPPING"],
    ["Acme Sales Tax", "TAX"],
    ["Acme Restocking Fee", "OTHER"],
    ["Acme Volume Discount", "DISCOUNT"],
  ])("%s pre-ticks %s", (name, kind) => {
    expect(suggestKind(name)).toBe(kind);
  });

  it("a plain product name pre-ticks nothing", () => {
    expect(suggestKind("Acme Cola 12 oz")).toBeNull();
  });

  it("an unmarked word-list hit is excluded; a marked one or a plain name is not", () => {
    expect(isExcluded("Acme Freight", null)).toBe(true);
    expect(isExcluded("Acme Freight", "SHIPPING")).toBe(false);
    expect(isExcluded("Acme Cola 12 oz", null)).toBe(false);
  });
});
