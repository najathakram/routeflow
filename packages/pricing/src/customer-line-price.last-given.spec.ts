import { customerLinePrice } from "./customer-line-price";
import { invoiceLineStart, lastGivenStart } from "./customer-line-price";

// W-1870 PR-2: the ONE start rule for a line's remembered price. Pack list $10, tier 1 (STANDARD) $10, tier 3 (SPECIAL) $8.
const product = {
  unit: "Box",
  unitsPerBox: 12,
  pricePerUnit: "10.00",
  priceTier2: "9.00",
  priceTier3: "8.00",
  priceTier4: null,
  priceTier5: null,
};
const listPrice = 10;
const std = customerLinePrice({ product, tier: 1 });
const special = customerLinePrice({ product, tier: 3 });
const layered = customerLinePrice({
  product,
  tier: 1,
  layer: [
    { ref: "pack", label: null, price: 7, listPrice: 10, source: "customer", aboveList: false },
  ],
});

describe("W-1870 P1: lastGivenStart, basis by basis", () => {
  it("a SPECIAL or layered resolved price never starts from history", () => {
    expect(lastGivenStart({ linePrice: special, listPrice, hist: { lastPrice: 5 } })).toBeNull();
    expect(lastGivenStart({ linePrice: layered, listPrice, hist: { lastPrice: 5 } })).toBeNull();
  });

  it("a last price below the resolved price is a last-discount at the last price", () => {
    expect(lastGivenStart({ linePrice: std, listPrice, hist: { lastPrice: 7.25 } })).toEqual({
      unitPrice: 7.25,
      priceType: "DISCOUNTED",
      basis: "last-discount",
      sendsPrice: true,
    });
  });

  it("a last price at or above the resolved price, with no sticky upsell, does not start", () => {
    expect(lastGivenStart({ linePrice: std, listPrice, hist: { lastPrice: 10 } })).toBeNull();
    expect(lastGivenStart({ linePrice: std, listPrice, hist: undefined })).toBeNull();
  });

  it("a sticky price above list starts as a MANUAL last-upsell at the last price", () => {
    expect(
      lastGivenStart({ linePrice: std, listPrice, hist: { lastPrice: 12, stickyPrice: 12 } }),
    ).toEqual({ unitPrice: 12, priceType: "MANUAL", basis: "last-upsell", sendsPrice: true });
  });

  it("with both a discount and an upsell on record the price is the last price and the type is MANUAL", () => {
    expect(
      lastGivenStart({ linePrice: std, listPrice, hist: { lastPrice: 7, stickyPrice: 12 } }),
    ).toEqual({ unitPrice: 7, priceType: "MANUAL", basis: "last-upsell", sendsPrice: true });
  });

  it("a SPECIAL-tier customer with a sticky upsell and no layer row starts from memory and sends nothing", () => {
    expect(
      lastGivenStart({
        linePrice: special,
        listPrice,
        hist: { lastPrice: 12, stickyPrice: 12 },
        memory: 12,
      }),
    ).toEqual({ unitPrice: 12, priceType: "MANUAL", basis: "memory", sendsPrice: false });
  });

  it("a unit line never starts", () => {
    expect(
      lastGivenStart({ linePrice: std, listPrice, hist: { lastPrice: 7 }, unitLine: true }),
    ).toBeNull();
  });
});

describe("W-1870 P2: invoiceLineStart refuses what it cannot send or cannot prove", () => {
  const base = { linePrice: std, listPrice, hist: { lastPrice: 7 }, unitLine: false };
  const start = (rowUnitsPerBox: unknown, productUnitsPerBox: unknown) =>
    invoiceLineStart({
      ...base,
      rowUnitsPerBox: rowUnitsPerBox as number | null,
      productUnitsPerBox: productUnitsPerBox as number | null,
    });

  it("the memory basis is refused", () => {
    expect(
      invoiceLineStart({
        linePrice: special,
        listPrice,
        hist: { lastPrice: 12, stickyPrice: 12 },
        memory: 12,
        unitLine: false,
        rowUnitsPerBox: 12,
        productUnitsPerBox: 12,
      }),
    ).toBeNull();
  });

  it("a pack mismatch is refused", () => {
    expect(start(12, 24)).toBeNull();
    expect(start(null, 12)).toBeNull();
  });

  it("a matching pack, and loose against loose, start", () => {
    expect(start(12, 12)).toMatchObject({ unitPrice: 7, basis: "last-discount", sendsPrice: true });
    expect(start(null, null)).not.toBeNull();
    expect(start(null, 1)).not.toBeNull();
    expect(start(1, null)).not.toBeNull();
  });

  it("an unknown pack never starts", () => {
    expect(start(0, 12)).toBeNull();
    expect(start(1.5, 12)).toBeNull();
    expect(start(undefined, 12)).toBeNull();
    expect(start(12, 0)).toBeNull();
    expect(start(12, undefined)).toBeNull();
  });

  it("a unit line is refused", () => {
    expect(
      invoiceLineStart({ ...base, unitLine: true, rowUnitsPerBox: 12, productUnitsPerBox: 12 }),
    ).toBeNull();
  });

  it("N1-guard: a line price that is not on the STANDARD basis (remembered, MANUAL) never starts", () => {
    const remembered = customerLinePrice({ product, tier: 1, remembered: 12 });
    expect(remembered.priceType).toBe("MANUAL");
    expect(
      invoiceLineStart({
        ...base,
        linePrice: remembered,
        rowUnitsPerBox: 12,
        productUnitsPerBox: 12,
      }),
    ).toBeNull();
    expect(
      invoiceLineStart({ ...base, linePrice: std, rowUnitsPerBox: 12, productUnitsPerBox: 12 }),
    ).not.toBeNull();
  });
});
