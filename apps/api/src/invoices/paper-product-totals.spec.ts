import { SEND_SNAPSHOT_INCLUDE } from "./invoice-send-snapshot";
import { invoiceFingerprint } from "./invoice-send-state";
import { paperProductTotals } from "./paper-product-totals";

const family = { id: "fam", name: "Acme Pod", tenantId: "t1" };
const flavor = (id: string, variantName: string, parent: object | null = family) => ({
  productId: id,
  product: {
    id,
    name: variantName,
    variantName,
    parentProductId: "fam",
    tenantId: "t1",
    parent: parent && { name: "Acme Pod", tenantId: (parent as { tenantId: string }).tenantId },
    unit: "each",
    unitsPerBox: 10,
  },
});

describe("paperProductTotals (W-2719)", () => {
  it("adds two flavors up under the family, and keeps typed lines in Other lines", () => {
    const rows = paperProductTotals([
      { ...flavor("a", "Grape"), qty: "20", boxes: 2, pieces: 0 },
      { ...flavor("b", "Lime"), qty: "5", boxes: 0, pieces: 5 },
      { productId: null, product: null, qty: 1 },
      { productId: null, product: null, qty: 1, systemKind: "NSF_FEE" },
    ]);
    expect(rows.map((r) => [r.name, r.headline, r.detail])).toEqual([
      ["Acme Pod", "25 pcs", "2 boxes · 5 pcs"],
      ["Other lines", "1 line", null],
    ]);
  });

  it("adds two flavors with no parent up by their names", () => {
    const named = (name: string, qty: number) => {
      const { product } = flavor(name, name);
      return { productId: name, product: { ...product, parentProductId: null, parent: null }, qty };
    };
    const rows = paperProductTotals([
      { ...named("ACME POD 30K 5-CT - MINT", 10), boxes: 1, pieces: 0 },
      { ...named("ACME POD 30K 5-CT - MANGO", 15), boxes: 1, pieces: 5 },
    ]);
    expect(rows.map((r) => [r.name, r.headline, r.detail])).toEqual([
      ["ACME POD 30K 5-CT", "25 pcs", "2 boxes · 5 pcs"],
    ]);
  });

  it("leaves the list off when one row has no total (the screens show it)", () => {
    const pods = [
      { ...flavor("a", "Grape"), qty: 20, boxes: 2, pieces: 0, unitsPerBox: 10 },
      { ...flavor("b", "Lime"), qty: 5, boxes: 0, pieces: 5, unitsPerBox: 10 },
    ];
    const bar = { id: "c", name: "Acme Bar", parentProductId: null, unit: "each" };
    const bare = { productId: "c", product: bar, qty: 3, boxes: null, pieces: null };
    expect(paperProductTotals([...pods, { ...bare, unitsPerBox: null }])).toHaveLength(2);
    expect(paperProductTotals([...pods, { ...bare, unitsPerBox: 10 }])).toEqual([]);
    expect(paperProductTotals([...pods, { ...bare, unitsPerBox: 10 }], ["Acme Bar"])).toEqual([]);
  });

  it("never prints another business's product name: the product keeps its own", () => {
    const foreign = { tenantId: "t2" };
    const rows = paperProductTotals([
      { ...flavor("a", "Grape", foreign), qty: 1, boxes: 0, pieces: 1 },
      { ...flavor("a", "Grape", foreign), qty: 2, boxes: 0, pieces: 2 },
    ]);
    expect(rows.map((r) => r.name)).toEqual(["Grape"]);
    expect(JSON.stringify(rows)).not.toContain("Acme Pod");
  });

  it("answers nothing when a family was never read", () => {
    const { parent, ...unread } = flavor("a", "Grape").product;
    expect(parent).toBeDefined();
    expect(
      paperProductTotals([
        { productId: "a", product: unread, qty: 1, boxes: 0, pieces: 1 },
        { ...flavor("b", "Lime"), qty: 1, boxes: 0, pieces: 1 },
        { ...flavor("c", "Mint"), qty: 1, boxes: 0, pieces: 1 },
      ]),
    ).toEqual([]);
  });

  it("claims no total when the pack size was not read", () => {
    const rows = (unitsPerBox: number | null | undefined) => {
      const line = (id: string, over: object) => {
        const l = flavor(id, id);
        return { ...l, product: { ...l.product, unitsPerBox }, ...over };
      };
      return paperProductTotals([
        line("a", { qty: 20, boxes: 2, pieces: 0, unitsPerBox: undefined }),
        line("b", { qty: 3, boxes: null, pieces: null, unitsPerBox: undefined }),
      ])[0];
    };
    // unread is not "no pack size": only a pack size that was read as none may add up the pieces
    expect(rows(undefined)).toMatchObject({ headline: "2 boxes · 3 pcs", detail: null });
    expect(rows(null).headline).toBe("23 pcs");
  });

  it("reads the pack size for an invoice, without changing what a sent copy hashes", () => {
    expect(SEND_SNAPSHOT_INCLUDE.items.include.product.select).toMatchObject({
      unitsPerBox: true,
    });
    const item = { description: "Grape", qty: 1, unitPrice: 1, product: { sku: "S" } };
    const inv = (product: object) => ({ items: [{ ...item, product }], payments: [] }) as never;
    expect(invoiceFingerprint(inv({ sku: "S", unitsPerBox: 10 }))).toBe(
      invoiceFingerprint(inv({ sku: "S" })),
    );
  });
});
