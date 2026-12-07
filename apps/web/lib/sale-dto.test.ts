import { adjustmentWire, buildSaleDto, type SaleDtoInput } from "./sale-dto";

const base: SaleDtoInput = {
  customerId: "cust-1",
  items: [{ productId: "p1", qty: 1 }],
  adjustment: 0,
  deliveredNow: true,
  send: true,
};

describe("buildSaleDto (W-1755)", () => {
  it("carries a surcharge as shippingFee and a discount as discountAmount, never both", () => {
    const plus = buildSaleDto({ ...base, adjustment: 5 });
    expect(plus.shippingFee).toBe(5);
    expect(plus).not.toHaveProperty("discountAmount");
    const minus = buildSaleDto({ ...base, adjustment: -3 });
    expect(minus.discountAmount).toBe(3);
    expect(minus).not.toHaveProperty("shippingFee");
    const none = buildSaleDto(base);
    expect(none).not.toHaveProperty("shippingFee");
    expect(none).not.toHaveProperty("discountAmount");
  });

  it("rounds the posted money to cents", () => {
    expect(buildSaleDto({ ...base, adjustment: 5.005 }).shippingFee).toBe(5.01);
  });

  it("sends no line discount or tax field, which OrderItemDto does not have", () => {
    const dto = buildSaleDto({ ...base, adjustment: 5 });
    expect(JSON.stringify(dto.items)).not.toMatch(/discount|taxable/i);
  });
});

describe("adjustmentWire (W-1755)", () => {
  it("maps the signed Adjustment: negative = discountAmount, positive = shippingFee, zero = neither", () => {
    expect(adjustmentWire(5)).toEqual({ shippingFee: 5 });
    expect(adjustmentWire(-3)).toEqual({ discountAmount: 3 });
    expect(adjustmentWire(0)).toEqual({});
  });

  it("rounds to cents and is never negative", () => {
    expect(adjustmentWire(5.005)).toEqual({ shippingFee: 5.01 });
    expect(adjustmentWire(-2.004).discountAmount).toBe(2);
    expect(Object.values(adjustmentWire(-7)).every((v) => (v ?? 0) >= 0)).toBe(true);
  });
});
