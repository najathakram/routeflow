import { NSF_FEE_DESCRIPTION_PREFIX } from "./nsf-line";
import { orderLineTest } from "./order-line-test";

/**
 * B1659 (decision F1): `orderLineTest` is the ONE "this invoice line bills an order line" test, shared by the
 * API's needs-review flag, reach rule, relink and detector, and by plain-node scripts.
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

  it("W-2743: capitals and outer spaces do not make a different name; other words do", () => {
    expect(isOrderLine({ productId: null, description: " custom TRAY " })).toBe(true);
    expect(isOrderLine({ productId: null, description: "Custom trays" })).toBe(false);
  });

  it("an NSF fee line is never an order line, stamped or by the transition prefix", () => {
    expect(
      isOrderLine({ productId: null, systemKind: "NSF_FEE", description: "Custom tray" }),
    ).toBe(false);
    const prefixed = `${NSF_FEE_DESCRIPTION_PREFIX} 1001`;
    expect(orderLineTest([{ name: prefixed }])({ systemKind: null, description: prefixed })).toBe(
      false,
    );
  });

  it("an order with no custom lines: only product lines count", () => {
    const test = orderLineTest([]);
    expect(test({ productId: null, description: "" })).toBe(false);
    expect(test({ productId: "p2", description: "" })).toBe(true);
  });

  it("a line with no description never matches a nameless order line", () => {
    expect(orderLineTest([{ name: null }])({ productId: null, description: null })).toBe(false);
    expect(orderLineTest([{ name: null }])({ productId: null })).toBe(false);
  });
});
