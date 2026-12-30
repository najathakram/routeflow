import { showOriginalPrice } from "./show-original-price";

describe("showOriginalPrice (W-3621)", () => {
  it("20.00 is not struck beside 20.00", () => {
    expect(showOriginalPrice({ unitPrice: 20, originalPrice: 20 }, false)).toBe(false);
    expect(showOriginalPrice({ unitPrice: "20.00", originalPrice: "20" }, false)).toBe(false);
    expect(showOriginalPrice({ unitPrice: 19.99, originalPrice: 20 }, false)).toBe(true);
  });
});
