import { orderLineTest } from "./invoice-partition";

/**
 * B1659 (decision F1): `orderLineTest` is the ONE "this invoice line bills an order line" test. Extracted verbatim from
 * invoicesNeedReview's closure; the needs-review flag, the reach rule, the relink and the detector all use it.
 */
describe("orderLineTest (B1659 F1)", () => {
  const isOrderLine = orderLineTest([{ name: null }, { name: "Custom tray" }, { name: undefined }]);

  it("a product line is an order line", () => {
    expect(isOrderLine({ productId: "p1", description: "Anything" })).toBe(true);
  });

  it("a product-less line named like a live custom order line is an order line", () => {
    expect(isOrderLine({ productId: null, description: "Custom tray" })).toBe(true);
  });

  it("a hand-added fee line (no product, no matching name) is not", () => {
    expect(isOrderLine({ productId: null, description: "Delivery surcharge" })).toBe(false);
  });

  it("an NSF fee line is never an order line", () => {
    expect(
      isOrderLine({ productId: null, systemKind: "NSF_FEE", description: "Custom tray" }),
    ).toBe(false);
  });

  it("an order with no custom lines: only product lines count", () => {
    const test = orderLineTest([]);
    expect(test({ productId: null, description: "" })).toBe(false);
    expect(test({ productId: "p2", description: "" })).toBe(true);
  });
});
