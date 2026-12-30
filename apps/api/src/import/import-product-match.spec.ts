import { buildMatchIndex, resolveProduct, type MatchCandidate } from "./import-product-match";

/** B1564 / C3 (import-stock decision 2026-12-02, Q3-O2): the one resolver an import row finds its product through. */
const P = (over: Partial<MatchCandidate> & { id: string; name: string }): MatchCandidate => ({
  sku: null,
  barcode: null,
  kind: "STANDARD",
  isActive: true,
  nameIsWhole: false,
  parentProductId: null,
  parent: null,
  unitsPerBox: null,
  unit: null,
  packLabel: null,
  baseUnitLabel: null,
  currentStock: 0,
  ...over,
});

const vape = P({ id: "fam-vape", name: "QA Vape", kind: "FAMILY" });
const pod = P({ id: "fam-pod", name: "QA Pod", kind: "FAMILY" });
const vapeMint = P({
  id: "v-vape-mint",
  name: "Mint",
  kind: "VARIANT",
  sku: "QA-VAPE-MINT",
  parentProductId: vape.id,
  parent: { name: "QA Vape" },
});
const podMint = P({
  id: "v-pod-mint",
  name: "Mint",
  kind: "VARIANT",
  sku: "QA-POD-MINT",
  parentProductId: pod.id,
  parent: { name: "QA Pod" },
});
const STOCK = { refuseKinds: ["FAMILY", "RECIPE"] };
const idOf = (o: ReturnType<typeof resolveProduct>) =>
  o.kind === "match" || o.kind === "inactive" || o.kind === "refused" ? o.product.id : null;

describe("resolveProduct (import rows -> one product)", () => {
  it("two active variants both named Mint: ambiguous", () => {
    const o = resolveProduct(
      buildMatchIndex([vape, pod, vapeMint, podMint]),
      { name: "Mint" },
      STOCK,
    );
    expect(o.kind).toBe("ambiguous");
  });

  it("an inactive and an active product with one name: the active one", () => {
    const old = P({ id: "old", name: "QA Cola", isActive: false });
    const live = P({ id: "live", name: "QA Cola" });
    const o = resolveProduct(buildMatchIndex([old, live]), { name: "qa cola" }, STOCK);
    expect(o.kind).toBe("match");
    expect(idOf(o)).toBe("live");
  });

  it("only an inactive product carries the name: the outcome is `inactive` (the caller decides)", () => {
    const old = P({ id: "old", name: "QA Old Cola", isActive: false });
    const o = resolveProduct(buildMatchIndex([old]), { name: "QA Old Cola" }, STOCK);
    expect(o.kind).toBe("inactive");
    expect(idOf(o)).toBe("old");
  });

  it("`Family - Mint` with one active variant of that family: a match", () => {
    const o = resolveProduct(
      buildMatchIndex([vape, pod, vapeMint, podMint]),
      { name: "QA Vape - Mint" },
      STOCK,
    );
    expect(o.kind).toBe("match");
    expect(idOf(o)).toBe(vapeMint.id);
  });

  it("a composed name that is also another product's literal name: ambiguous", () => {
    const literal = P({ id: "lit", name: "QA Vape - Mint" });
    const o = resolveProduct(
      buildMatchIndex([vape, vapeMint, literal]),
      { name: "QA Vape - Mint" },
      STOCK,
    );
    expect(o.kind).toBe("ambiguous");
  });

  it("a FAMILY container and a RECIPE are refused for stock", () => {
    const recipe = P({ id: "rec", name: "QA Mix Box", kind: "RECIPE", sku: "QA-MIX" });
    const index = buildMatchIndex([vape, vapeMint, recipe]);
    expect(resolveProduct(index, { name: "QA Vape" }, STOCK)).toMatchObject({
      kind: "refused",
      product: { id: vape.id },
    });
    expect(resolveProduct(index, { sku: "QA-MIX" }, STOCK)).toMatchObject({
      kind: "refused",
      product: { id: "rec" },
    });
  });

  it("two SKUs that differ only by case: ambiguous", () => {
    const a = P({ id: "a", name: "QA Cola A", sku: "QA-COLA24" });
    const b = P({ id: "b", name: "QA Cola B", sku: "qa-cola24" });
    const o = resolveProduct(buildMatchIndex([a, b]), { sku: "QA-cola24" }, STOCK);
    expect(o.kind).toBe("ambiguous");
  });

  it("one SKU cell that is one product's SKU and another's barcode: ambiguous", () => {
    const a = P({ id: "a", name: "QA Cola A", sku: "0123456789" });
    const b = P({ id: "b", name: "QA Cola B", barcode: "0123456789" });
    const o = resolveProduct(buildMatchIndex([a, b]), { sku: "0123456789" }, STOCK);
    expect(o.kind).toBe("ambiguous");
  });

  it("SKU matching is trimmed and case-insensitive", () => {
    const a = P({ id: "a", name: "QA Cola A", sku: "QA-COLA24" });
    const o = resolveProduct(buildMatchIndex([a]), { sku: "  qa-cola24 " }, STOCK);
    expect(idOf(o)).toBe("a");
  });

  it("another tenant's Product ID (not among the candidates) is a miss, with no fall-through to SKU or name", () => {
    const a = P({ id: "a", name: "QA Cola A", sku: "QA-COLA24" });
    const o = resolveProduct(
      buildMatchIndex([a]),
      { id: "other-tenant-id", sku: "QA-COLA24", name: "QA Cola A" },
      STOCK,
    );
    expect(o).toEqual({ kind: "none", by: "id" });
  });

  it("order: Product ID, then SKU, then barcode, then name", () => {
    const byId = P({ id: "by-id", name: "QA One" });
    const bySku = P({ id: "by-sku", name: "QA Two", sku: "S-1" });
    const byBarcode = P({ id: "by-barcode", name: "QA Three", barcode: "B-1" });
    const byName = P({ id: "by-name", name: "QA Four" });
    const index = buildMatchIndex([byId, bySku, byBarcode, byName]);
    const all = { id: "by-id", sku: "S-1", barcode: "B-1", name: "QA Four" };
    expect(idOf(resolveProduct(index, all, STOCK))).toBe("by-id");
    expect(idOf(resolveProduct(index, { ...all, id: "" }, STOCK))).toBe("by-sku");
    expect(idOf(resolveProduct(index, { ...all, id: "", sku: "" }, STOCK))).toBe("by-barcode");
    expect(idOf(resolveProduct(index, { name: "QA Four", sku: "nope" }, STOCK))).toBe("by-name");
  });

  it("nothing carries the keys: none", () => {
    expect(resolveProduct(buildMatchIndex([vape]), { name: "QA New Gum" }, STOCK)).toEqual({
      kind: "none",
      by: null,
    });
  });
});
