import { UNIT_UNKNOWN_TEXT as SHARED_UNKNOWN } from "@routeflow/types/api/legacy-item-review";
import { isProductUseLine } from "../legacy-predicates";
import { suggestKind, isExcluded } from "./item-kind";
import { suggestUnit, unitText, UNIT_UNKNOWN_TEXT } from "./item-unit";

describe("PR-12 unit (OD-3)", () => {
  it("an unconfirmed unit reads 'unit unknown' in every use", () => {
    expect(UNIT_UNKNOWN_TEXT).toBe("unit unknown");
    expect(UNIT_UNKNOWN_TEXT).toBe(SHARED_UNKNOWN); // the api-local copy is pinned to the shared one
    expect(unitText(null)).toBe("unit unknown");
    expect(unitText("  ")).toBe("unit unknown");
    expect(unitText("Case")).toBe("Case");
  });

  const product = {
    unit: "Case",
    pricePerUnit: "24",
    unitsPerBox: 12,
    baseUnitLabel: null,
    packLabel: "Case",
  } as any;

  it("a source price equal to the case price pre-fills the pack unit", () => {
    expect(suggestUnit({ sourcePrice: 24, ladder: product, boxed: false })).toBe("Case");
  });

  it("a source price equal to the case price over the pieces pre-fills the piece unit", () => {
    expect(suggestUnit({ sourcePrice: 2, ladder: product, boxed: false })).toBe("Piece");
  });

  it("no price match and a boxed line pre-fills the owner's default, cases", () => {
    expect(suggestUnit({ sourcePrice: 7.13, ladder: product, boxed: true })).toBe("Case");
  });

  it("no price match and not boxed pre-fills nothing", () => {
    expect(suggestUnit({ sourcePrice: 7.13, ladder: product, boxed: false })).toBeNull();
    expect(suggestUnit({ sourcePrice: 7.13, ladder: null, boxed: false })).toBeNull();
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

  it("a credit card surcharge is a fee (OTHER), tested before discount like classifyLine", () => {
    expect(suggestKind("Acme Credit Card Surcharge")).toBe("OTHER");
  });

  it("an unmarked 'Acme Sanding Disc' pre-ticks DISCOUNT, is not excluded, and is a product use", () => {
    const name = "Acme Sanding Disc";
    expect(suggestKind(name)).toBe("DISCOUNT");
    expect(isExcluded(name, null)).toBe(false);
    const line = {
      kind: "PRODUCT" as const,
      itemName: name,
      description: null,
      quantity: 1,
      total: 5,
      voided: false,
      documentKind: "INVOICE" as const,
    };
    expect(isProductUseLine(line)).toBe(true);
  });

  it.each(["Acme Freight", "Acme Sales Tax", "Acme Restocking Fee"])(
    "excluded agrees with isProductUseLine for %s",
    (name) => {
      const line = {
        kind: "PRODUCT" as const,
        itemName: name,
        description: null,
        quantity: 1,
        total: 5,
        voided: false,
        documentKind: "INVOICE" as const,
      };
      expect(isExcluded(name, null)).toBe(!isProductUseLine(line));
    },
  );

  it("an unmarked word-list hit is excluded; a marked one or a plain name is not", () => {
    expect(isExcluded("Acme Freight", null)).toBe(true);
    expect(isExcluded("Acme Freight", "SHIPPING")).toBe(false);
    expect(isExcluded("Acme Cola 12 oz", null)).toBe(false);
  });
});
