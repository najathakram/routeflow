import { showsDealsChip } from "./deals-chip";

const c = (deals: number, allOnDeal = false) => ({ collections: { deals, allOnDeal } });

describe("showsDealsChip (UX guide B18)", () => {
  it("hides the chip when every product is a deal", () => {
    expect(showsDealsChip(c(5, true))).toBe(false);
  });
  it("shows the chip when every main product has a deal on some of its variants only", () => {
    expect(showsDealsChip(c(3))).toBe(true); // three tiles, all three under Deals
  });
  it("shows the chip when some products are deals", () => {
    expect(showsDealsChip(c(1))).toBe(true);
  });
  it("hides the chip when there are no deals", () => {
    expect(showsDealsChip(c(0))).toBe(false);
  });
});
