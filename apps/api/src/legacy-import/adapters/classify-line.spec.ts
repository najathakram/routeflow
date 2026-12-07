import { isProductUseLine } from "../legacy-predicates";
import { classifyLine } from "./classify-line";

const base = {
  itemName: null,
  description: null,
  quantity: null,
  unitPrice: null,
  total: null,
};

// T3 (SA-1295): the classifier never invents a quantity of 1.
describe("classifyLine (T3)", () => {
  it("a named item with price and total but NO quantity is a PRODUCT with qty null", () => {
    const r = classifyLine({ ...base, itemName: "Acme Widget", unitPrice: 4.5, total: 4.5 });
    expect(r.kind).toBe("PRODUCT");
    expect(r.quantity).toBeNull();
    expect(r.total).toBe(4.5);
  });

  it("a named item with quantity keeps that quantity and the file total", () => {
    const r = classifyLine({
      ...base,
      itemName: "Acme Widget",
      quantity: 3,
      unitPrice: 3.33,
      total: 10,
    });
    expect(r).toMatchObject({ kind: "PRODUCT", quantity: 3, total: 10 });
  });

  it("no item, total only, a shipping word -> SHIPPING", () => {
    expect(classifyLine({ ...base, description: "Shipping", total: 12 }).kind).toBe("SHIPPING");
    expect(classifyLine({ ...base, description: "Freight", total: 12 }).kind).toBe("SHIPPING");
  });

  it("no item, total only, a discount word or a negative total -> DISCOUNT", () => {
    expect(classifyLine({ ...base, description: "Discount", total: 5 }).kind).toBe("DISCOUNT");
    expect(classifyLine({ ...base, description: "Adjustment", total: -5 }).kind).toBe("DISCOUNT");
  });

  it("no item, total only, positive, unrecognised word -> OTHER, never guessed as shipping", () => {
    expect(classifyLine({ ...base, description: "Misc", total: 5 }).kind).toBe("OTHER");
  });

  it("no numbers at all -> NOTE", () => {
    const r = classifyLine({ ...base, description: "Please call before delivery" });
    expect(r).toMatchObject({ kind: "NOTE", quantity: null, total: null });
  });

  it("no item but a quantity or price -> OTHER, quantity untouched", () => {
    expect(classifyLine({ ...base, description: "x", quantity: 2, unitPrice: 1 }).kind).toBe(
      "OTHER",
    );
  });

  it("never rebuilds a missing total from quantity x price", () => {
    const r = classifyLine({ ...base, itemName: "Acme Widget", quantity: 3, unitPrice: 2 });
    expect(r.total).toBeNull();
  });
});

// W-1437 PR-3 (C9, C10, B1576): kinds the file states, never retyped by item name for products.
describe("classifyLine (line kinds)", () => {
  it("an item-named Sales Tax line is not PRODUCT", () => {
    const r = classifyLine({ ...base, itemName: "Sales Tax", quantity: 1, unitPrice: 2, total: 2 });
    expect(r.kind).toBe("OTHER");
  });

  it("a positive card surcharge is OTHER", () => {
    expect(classifyLine({ ...base, description: "Credit card surcharge", total: 3 }).kind).toBe(
      "OTHER",
    );
  });

  it("guards: Void Fill Bags stays PRODUCT, a negative Store credit stays DISCOUNT", () => {
    expect(classifyLine({ ...base, itemName: "Void Fill Bags", quantity: 2, total: 8 }).kind).toBe(
      "PRODUCT",
    );
    expect(classifyLine({ ...base, description: "Store credit", total: -5 }).kind).toBe("DISCOUNT");
  });

  it("guard: description-only Delivery fee and Fuel surcharge stay SHIPPING", () => {
    expect(classifyLine({ ...base, description: "Delivery fee", total: 6 }).kind).toBe("SHIPPING");
    expect(classifyLine({ ...base, description: "Fuel surcharge", total: 6 }).kind).toBe(
      "SHIPPING",
    );
  });

  it("an item-named shipping line is excluded from product uses", () => {
    const l = { ...base, itemName: "Shipping", quantity: 1, unitPrice: 9, total: 9 };
    const r = classifyLine(l);
    expect(r.kind).toBe("PRODUCT");
    expect(isProductUseLine({ ...l, ...r, voided: false, documentKind: "INVOICE" })).toBe(false);
  });
});
