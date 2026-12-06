import { saleTotals } from "@routeflow/pricing";
import { newDocumentDiscountBase } from "@/lib/discount-tax-base";
import { buildSaleDto, saleBodyTotals, type SaleDtoInput } from "./sale-dto";

const base: SaleDtoInput = {
  customerId: "cust-1",
  items: [{ productId: "p1", qty: 1 }],
  adjustment: 0,
  deliveredNow: true,
  send: true,
};
const line = { unitPrice: 10, qty: 1 };
const o = { taxRate: 0.08, isTaxExempt: false, discountBase: newDocumentDiscountBase() };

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

describe("saleBodyTotals (W-1755)", () => {
  it("prices the body the way the server's saleTotals does: untaxed shipping, every line taxed", () => {
    const body = buildSaleDto({ ...base, adjustment: 5 });
    const t = saleBodyTotals(body, [line], o);
    expect(t.total).toBe(15.8);
    expect(t).toEqual(saleTotals([line], { ...o, discount: 0, shipping: 5 }));
  });

  it("an exempt customer owes no tax and a discount comes off before tax", () => {
    expect(saleBodyTotals(buildSaleDto(base), [line], { ...o, isTaxExempt: true }).total).toBe(10);
    const t = saleBodyTotals(buildSaleDto({ ...base, adjustment: -3 }), [line], o);
    expect(t.total).toBe(saleTotals([line], { ...o, discount: 3 }).total);
  });
});
