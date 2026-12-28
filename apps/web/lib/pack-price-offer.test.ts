import { packPriceOffer } from "./pack-price-offer";

/** W-3404 P1-P5: the words and the prices of the offer after a new box size. Literals only. */
const each = { unit: "each", unitsPerBox: null };
const priced = (
  unit: string,
  unitsPerBox: number | null,
  pricePerUnit: string,
  priceTier2 = "0",
) => ({
  unit,
  unitsPerBox,
  pricePerUnit,
  priceTier2,
  priceTier3: "0",
  priceTier4: "0",
  priceTier5: "0",
});

describe("packPriceOffer", () => {
  it("P1: each, no size to 5, 15.00 / 13.00 / blank", () => {
    expect(packPriceOffer(each, priced("each", 5, "15.00", "13.00"))).toEqual({
      title: "$15.00 now counts for a box of 5.",
      text: "If $15.00 is the price of one piece, a box of 5 is $75.00.",
      hasTiers: true,
      button: "Use $75.00 a box",
      done: "a box of 5 is now $75.00.",
      standing:
        "It is on a standing order, and that quantity now counts boxes too. Change the quantity before the price.",
      from: { pricePerUnit: "15.00", priceTier2: "13.00" },
      to: { pricePerUnit: "75.00", priceTier2: "65.00" },
    });
  });

  it("P1: no tier set: nothing is said about tiers", () => {
    expect(packPriceOffer(each, priced("each", 5, "15.00"))).toMatchObject({
      hasTiers: false,
      to: { pricePerUnit: "75.00" },
    });
  });

  it("P2: can, no size to 12, 1.25", () => {
    expect(packPriceOffer({ unit: "can" }, priced("can", 12, "1.25"))).toMatchObject({
      text: "If $1.25 is the price of one can, a box of 12 is $15.00.",
      to: { pricePerUnit: "15.00" },
    });
  });

  it.each(["case", "Box", "pack"])("P3: %s with no size was priced per pack: no offer", (unit) => {
    expect(packPriceOffer({ unit }, priced(unit, 12, "120.00"))).toBeNull();
    expect(packPriceOffer({ unit, unitsPerBox: 12 }, priced(unit, null, "120.00"))).toBeNull();
  });

  it("P3: case 12 to 24, 120.00", () => {
    expect(
      packPriceOffer({ unit: "Case", unitsPerBox: 12 }, priced("Case", 24, "120.00")),
    ).toMatchObject({
      title: "$120.00 now counts for a case of 24.",
      text: "If $120.00 is the price of a case of 12, a case of 24 is $240.00.",
      button: "Use $240.00 a case",
      standing: expect.stringContaining("now counts cases of 24 too."),
    });
  });

  it("P4: 5 to 6, 75.00 / 65.00", () => {
    expect(
      packPriceOffer({ unit: "each", unitsPerBox: 5 }, priced("each", 6, "75.00", "65.00")),
    ).toMatchObject({
      title: "$75.00 now counts for a box of 6.",
      text: "If $75.00 is the price of a box of 5, a box of 6 is $90.00.",
      standing: expect.stringContaining("now counts boxes of 6 too."),
      to: { pricePerUnit: "90.00", priceTier2: "78.00" },
    });
  });

  it("P4: 5 to none, 75.00 / 65.00; 3 to none, 10.00", () => {
    expect(
      packPriceOffer({ unit: "each", unitsPerBox: 5 }, priced("each", null, "75.00", "65.00")),
    ).toMatchObject({
      title: "$75.00 now counts for one piece.",
      text: "If $75.00 is the price of a box of 5, one piece is $15.00.",
      button: "Use $15.00 for one piece",
      done: "one piece is now $15.00.",
      standing: expect.stringContaining("now counts pieces too."),
      to: { pricePerUnit: "15.00", priceTier2: "13.00" },
    });
    expect(
      packPriceOffer({ unit: "each", unitsPerBox: 3 }, priced("each", null, "10.00")),
    ).toMatchObject({ to: { pricePerUnit: "3.33" } });
  });

  it("P5: no offer for a price of 0, the same size, a size of 1, or a price that would round to 0", () => {
    expect(packPriceOffer(each, priced("each", 5, "0.00"))).toBeNull();
    expect(packPriceOffer({ ...each, unitsPerBox: 5 }, priced("each", 5, "15.00"))).toBeNull();
    expect(packPriceOffer({ ...each, unitsPerBox: 1 }, priced("each", null, "15.00"))).toBeNull();
    expect(packPriceOffer({ ...each, unitsPerBox: 5 }, priced("each", null, "0.02"))).toBeNull();
  });
});
