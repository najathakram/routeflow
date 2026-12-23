/**
 * W-2854: on the edit page a new price never carries the old price's reason, and a reason alone is an edit.
 */
jest.mock("@/lib/api/product-units", () => ({ useProductUnits: () => ({ data: [] }) }));
jest.mock("@/lib/api/margin", () => ({ useMarginConfig: () => ({ data: undefined }) }));
jest.mock("@/lib/api/products", () => ({ useProducts: () => ({ data: undefined }) }));

import { buildItemUpdates, offersReason, priceWrite } from "./_components/order-line-edit";

const move = { originalUnitPrice: 18, originalOverrideReason: "price match" };
const orig = [
  {
    id: "li-1",
    productId: "p",
    qty: 2,
    unitPrice: 18,
    overrideReason: "price match",
  },
] as never;
const edited = (o: Record<string, unknown> = {}) =>
  [
    {
      id: "li-1",
      productId: "p",
      productName: "Widget",
      qty: 2,
      unitPrice: 18,
      basePrice: 20,
      originalQty: 2,
      cancelled: false,
      overrideReason: "price match",
      ...o,
    },
  ] as never;

describe("edit page — the reason follows the price (W-2854)", () => {
  it("a new price drops the old reason; going back brings it back", () => {
    const moved = priceWrite({ ...move, overrideReason: "price match" }, 29);
    expect(moved).toEqual({ unitPrice: 29, overrideReason: undefined });
    expect(priceWrite({ ...move, ...moved }, 18)).toEqual({
      unitPrice: 18,
      overrideReason: "price match",
    });
  });

  it("a reason typed for the new price stays while the price is adjusted", () => {
    expect(priceWrite({ ...move, overrideReason: "bulk" }, 27)).toEqual({ unitPrice: 27 });
  });

  it("only the count changes: no reason is sent", () => {
    expect(buildItemUpdates(edited({ qty: 3 }), orig)[0]).not.toHaveProperty("overrideReason");
  });

  it.each([
    ["edited", "dented cans"],
    ["emptied", ""],
  ])("only the reason is %s: it is sent, with no price", (_name, overrideReason) => {
    const [update] = buildItemUpdates(edited({ overrideReason }), orig);
    expect(update).toMatchObject({ id: "li-1", overrideReason });
    expect(update).not.toHaveProperty("unitPrice");
  });

  it("a new price with no reason typed sends none", () => {
    const [update] = buildItemUpdates(edited({ unitPrice: 29, overrideReason: undefined }), orig);
    expect(update.unitPrice).toBe(29);
    expect(update.overrideReason).toBeUndefined();
  });

  it("a product added on a unit, its price untouched, offers no reason: it is the customer's own price, not list", () => {
    // Case picked for a special-price customer: unit price = their price, basePrice = list
    const added = {
      isNew: true,
      productId: "p",
      unitPrice: 8,
      basePrice: 10,
      reasonBaselinePrice: 8,
    };
    expect(offersReason(added as never)).toBe(false);
    expect(offersReason({ ...added, unitPrice: 9 } as never)).toBe(true);
  });

  it("only the reason changed: the entry is the id, the action and the text, no quantity", () => {
    const [update] = buildItemUpdates(edited({ overrideReason: "dented cans" }), orig);
    expect(update).toEqual({ id: "li-1", action: "UPDATE", overrideReason: "dented cans" });
  });

  it("quantity and reason both changed: the new reason goes with the quantity", () => {
    const [update] = buildItemUpdates(edited({ qty: 6, overrideReason: "dented cans" }), orig);
    expect(update).toMatchObject({ id: "li-1", qty: 6, overrideReason: "dented cans" });
  });
});
