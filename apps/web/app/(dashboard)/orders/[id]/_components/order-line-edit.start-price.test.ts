import { addedLineStartPrice } from "./order-line-edit";

/** B14 (SA-1072): a line added during an edit. List 10, Retail base 10 unless the row says otherwise. */
describe("addedLineStartPrice", () => {
  it("a tier price remembered from a SPECIAL line doesn't start the line", () => {
    expect(addedLineStartPrice({ lastPrice: 12, stickyPrice: null }, 10, 10, false)).toBe(10);
  });

  it("guard: a real upsell starts the line", () => {
    expect(addedLineStartPrice({ lastPrice: 12, stickyPrice: 12 }, 10, 10, false)).toBe(12);
  });

  it("guard: a discount below the base starts the line, whatever its type", () => {
    expect(addedLineStartPrice({ lastPrice: 7, stickyPrice: null }, 8, 10, false)).toBe(7);
  });

  it("guard: a contracted tier beats the memory", () => {
    expect(addedLineStartPrice({ lastPrice: 12, stickyPrice: 12 }, 8, 10, true)).toBe(8);
  });

  it("guard: no history keeps the base", () => {
    expect(addedLineStartPrice(undefined, 8, 10, false)).toBe(8);
  });

  describe("addedLineStartPrice and a price remembered at another pack (W-1871)", () => {
    const hist = { lastPrice: 9, stickyPrice: null, lastUnitsPerBox: 12 };

    it("a discount sold at pack 12 does not start a pack-24 line (base)", () => {
      expect(addedLineStartPrice(hist, 10, 10, false, 24)).toBe(10);
    });
    it("an upsell sold at pack 12 does not start a pack-24 line (base)", () => {
      expect(
        addedLineStartPrice(
          { lastPrice: 12, stickyPrice: 12, lastUnitsPerBox: 12 },
          10,
          10,
          false,
          24,
        ),
      ).toBe(10);
    });
    it("same-pack pin: the same discount at pack 12 on a pack-12 product still starts", () => {
      expect(addedLineStartPrice(hist, 10, 10, false, 12)).toBe(9);
    });
    it("neutral: a null row pack, an unknown product pack or a legacy 0 start as before", () => {
      expect(addedLineStartPrice({ ...hist, lastUnitsPerBox: null }, 10, 10, false, 24)).toBe(9);
      expect(addedLineStartPrice(hist, 10, 10, false, undefined)).toBe(9);
      expect(addedLineStartPrice(hist, 10, 10, false, 0)).toBe(9);
    });
  });
});
