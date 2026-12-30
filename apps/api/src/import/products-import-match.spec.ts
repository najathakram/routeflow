/** B1567 PR-3 (C10): the products import's row matching on the one resolver. */
import { buildMatchIndex, type MatchCandidate } from "./import-product-match";
import { PRODUCT_ID_MISS, matchByKeys, matchByName } from "./products-import-match";

const product = (over: Partial<MatchCandidate>): MatchCandidate => ({
  id: "p",
  name: "Cola",
  sku: null,
  barcode: null,
  kind: "STANDARD",
  isActive: true,
  nameIsWhole: false,
  parentProductId: null,
  parent: null,
  unitsPerBox: null,
  unit: "each",
  packLabel: null,
  baseUnitLabel: null,
  currentStock: 0,
  ...over,
});

const cola = product({ id: "cola", name: "QA Cola 24pk", sku: "QA-COLA24", barcode: "0001" });
const mint = product({
  id: "mint",
  name: "Mint",
  sku: "QA-VAPE-MINT",
  parentProductId: "vape",
  parent: { name: "QA Vape" },
});
const vape = product({ id: "vape", name: "QA Vape", kind: "FAMILY" });

describe("products import matching (C10)", () => {
  const index = buildMatchIndex([cola, mint, vape]);

  it("a SKU in another case matches the product, and the row keeps the stored SKU", () => {
    expect(matchByKeys(index, { sku: "qa-cola24" })).toEqual({
      kind: "match",
      id: "cola",
      keepName: false,
      keepSku: true,
    });
  });

  it("Product ID first: it wins over a SKU naming another product, and never rewrites SKU or name", () => {
    expect(matchByKeys(index, { id: "mint", sku: "QA-COLA24" })).toEqual({
      kind: "match",
      id: "mint",
      keepName: true,
      keepSku: true,
    });
  });

  it("a Product ID that matches nothing skips the row; no fall-through to the SKU", () => {
    expect(matchByKeys(index, { id: "gone", sku: "QA-COLA24" })).toEqual({
      kind: "skip",
      reason: PRODUCT_ID_MISS,
    });
  });

  it("two products whose SKUs differ only in case are ambiguous, never a guess", () => {
    const twin = product({ id: "twin", name: "Twin", sku: "qa-cola24" });
    expect(matchByKeys(buildMatchIndex([cola, twin]), { sku: "QA-Cola24" })).toMatchObject({
      kind: "skip",
      reason: "ambiguous sku (2 products match)",
    });
  });

  it("W1: a barcode hit whose product carries another SKU is skipped", () => {
    expect(matchByKeys(index, { sku: "NEW-1", barcode: "0001" })).toMatchObject({
      kind: "skip",
      reason: expect.stringContaining("SKU differs from the product matched by barcode"),
    });
  });

  it("a composed Family - Variant name matches the variant and never renames it", () => {
    expect(matchByName(index, "QA Vape - Mint")).toEqual({
      kind: "match",
      id: "mint",
      keepName: true,
      keepSku: false,
    });
  });

  it("I1: a name hit carrying another SKU is skipped", () => {
    expect(matchByName(index, "QA Cola 24pk", "OTHER-9")).toEqual({
      kind: "skip",
      reason: "SKU OTHER-9 not found; name matches a product with SKU QA-COLA24",
    });
  });

  it("an inactive product still matches (the inactive-product policy is owner box 1)", () => {
    const old = product({ id: "old", name: "QA Old Cola", isActive: false });
    expect(matchByName(buildMatchIndex([old]), "qa old cola")).toMatchObject({
      kind: "match",
      id: "old",
    });
  });
  it("R-914 (4): a SKU cell that hits a product barcode never rewrites that barcode: the row is skipped", () => {
    expect(matchByKeys(index, { sku: "0001", barcode: "0002" })).toEqual({
      kind: "skip",
      reason:
        "SKU 0001 is the barcode of a product with SKU QA-COLA24; a SKU match never changes a barcode. Change barcodes in the product editor",
    });
  });

  it("R-914 (4): a SKU cell that hits a product barcode still matches when the row keeps that barcode (guard)", () => {
    expect(matchByKeys(index, { sku: "0001" })).toEqual({
      kind: "match",
      id: "cola",
      keepName: false,
      keepSku: true,
    });
    expect(matchByKeys(index, { sku: "0001", barcode: "0001" })).toEqual({
      kind: "match",
      id: "cola",
      keepName: false,
      keepSku: true,
    });
  });

  it("R-1331: a Barcode cell that hits a product SKU never rewrites that product's barcode: the row is skipped", () => {
    // Today: matched by barcode with keepSku:false, so the row's "barcode" QA-COLA24 overwrites cola's barcode 0001.
    expect(matchByKeys(index, { barcode: "QA-COLA24" })).toEqual({
      kind: "skip",
      reason:
        "Barcode QA-COLA24 is the SKU of a product with barcode 0001; a barcode match never changes a barcode it did not match. Change barcodes in the product editor",
    });
  });

  it("R-1331: a Barcode cell that hits the product's own barcode still matches (guard)", () => {
    expect(matchByKeys(index, { barcode: "0001" })).toEqual({
      kind: "match",
      id: "cola",
      keepName: false,
      keepSku: false,
    });
  });
});
