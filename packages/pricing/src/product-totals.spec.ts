import { formatInvoiceLineCounts } from "./line-counts";
import {
  DEFAULT_PRODUCT_TOTALS_PLACES,
  PRODUCT_TOTALS_PLACES,
  parseProductTotalsPlaces,
  productFamily,
  wrapBetween,
} from "./product-totals";

describe("productFamily (W-2719)", () => {
  const own = { key: "v", name: "Blueberry" };
  const p = { id: "v", name: "Blueberry" };

  it("is the parent when the read named it", () => {
    expect(productFamily({ ...p, parentProductId: "f", parent: { name: "Acme Pod" } })).toEqual({
      key: "f",
      name: "Acme Pod",
    });
  });

  it("is the product itself with no parent, or a parent the server dropped", () => {
    expect(productFamily({ ...p, parentProductId: null })).toEqual(own);
    expect(productFamily({ ...p, parentProductId: "f", parent: null })).toEqual(own);
  });

  it("is unknown with no product, or a parent that was never read", () => {
    expect(productFamily(undefined)).toBeUndefined();
    expect(productFamily({ ...p, parentProductId: "f" })).toBeUndefined();
  });
});

describe("parseProductTotalsPlaces (W-2719 part 2)", () => {
  const screens = ["invoices", "orders", "counter"];

  it("has six places, the three screens on by default", () => {
    expect(PRODUCT_TOTALS_PLACES).toEqual([...screens, "invoicePdf", "packingSlip", "receipt"]);
    expect(DEFAULT_PRODUCT_TOTALS_PLACES).toEqual(screens);
  });

  it.each([undefined, null, "", "not json", "{}", '"invoices"'])(
    "never saved or unreadable (%p) is the default",
    (raw) => {
      expect(parseProductTotalsPlaces(raw)).toEqual(screens);
    },
  );

  it("a saved empty list means none", () => {
    expect(parseProductTotalsPlaces("[]")).toEqual([]);
  });

  it("drops unknown values and repeats", () => {
    expect(parseProductTotalsPlaces('["counter","estimates",3,"counter","receipt"]')).toEqual([
      "counter",
      "receipt",
    ]);
  });
});

describe("wrapBetween (W-2719)", () => {
  it("wraps between units only, never inside one", () => {
    expect(wrapBetween("2 boxes · 12 display cases · 5 pcs")).toBe(
      "2\u00a0boxes · 12\u00a0display\u00a0cases · 5\u00a0pcs",
    );
  });
});

describe("the invoice's Items row (W-2719, W-2776)", () => {
  it("shows the lines only when one line is unclear", () => {
    const packed = { qty: 2, unit: "each", product: { unit: "each", unitsPerBox: 10 } };
    expect(formatInvoiceLineCounts([packed, { qty: 3, unit: "each" }])).toBe("2 lines");
  });
});
