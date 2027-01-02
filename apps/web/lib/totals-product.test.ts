import { totalsProduct, withTwins } from "./totals-product";

// W-4049: two different products of one family that would read the same both show their full name.
const line = (id: string, name: string, variantName: string, family = "fam") => ({
  product: totalsProduct({
    id,
    name,
    variantName,
    nameIsWhole: true,
    parentProductId: family,
    parent: { name: "Acme Wave 5ct" },
  }),
});
const twins = (...lines: ReturnType<typeof line>[]) =>
  withTwins(lines).map((l) => l.product?.parent === null);
const MINT = line("a", "Acme Wave Mint", "Mint");

describe("withTwins", () => {
  it("marks both, comparing without capitals and outer spaces", () => {
    expect(twins(MINT, line("b", "Acme Wave MINT  5ct", "MINT"))).toEqual([true, true]);
  });

  it("leaves two lines of one product, another family and a line without facts alone", () => {
    expect(twins(MINT, MINT)).toEqual([false, false]);
    expect(twins(MINT, line("b", "Acme Wave Mint 5ct", "Mint", "other"))).toEqual([false, false]);
    expect(twins(MINT, { product: undefined })).toEqual([false, false]);
  });
});
