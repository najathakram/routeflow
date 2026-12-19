/**
 * B1580 / S19b: the products preview's "tier left above the Rate" warning reads each pack tier the way the price grid and
 * the units_prices_v2 resolver do (buildLadderView): a blank or 0 cell follows the Rate, so it is never "above" it. An
 * Auto-flagged cell holding a number follows the Rate once the write path is complete; until then (B1581 S1 amendment 1)
 * a number under the bit that is not a copy of Retail is what the grid bills, so it counts as set.
 */
import { PACK_WRITE_PATH_COMPLETE } from "@routeflow/pricing";
import { tiersAboveRate } from "./import-price-ladder";

describe("tiersAboveRate (B1580): the grid's reading of each pack tier", () => {
  const none = new Set<string>();
  const tier2Note = {
    text: "Price Tier 2 will be 40.00, above the Rate 30.00.",
    next: "Lower Price Tier 2 in the file, or raise the Rate, then import again.",
  };

  it("a set tier above the new Rate warns, naming the tier and both figures (guard)", () => {
    expect(tiersAboveRate({ pricePerUnit: 30, priceTier2: 40 }, none)).toEqual([tier2Note]);
  });

  it("a blank or 0 tier follows the Rate: no warning (guard)", () => {
    expect(tiersAboveRate({ pricePerUnit: 30, priceTier2: null, priceTier3: 0 }, none)).toEqual([]);
  });

  it("an Auto tier (its packAuto bit set) holding a number is read the way the grid reads it", () => {
    // packAuto bit 1 = Tier 2 is Auto; 40.00 is a number that is not a copy of the Rate (SA-795 P8). After the write path is
    // complete the bit is the truth and the tier follows the Rate; before that (B1581 S1 amendment 1) the column is the
    // billing truth, so the grid bills 40.00 and the warning is right. The preview follows whichever the grid does.
    expect(tiersAboveRate({ pricePerUnit: 30, priceTier2: 40, packAuto: 0b10 }, none)).toEqual(
      PACK_WRITE_PATH_COMPLETE ? [] : [tier2Note],
    );
  });

  it("an Auto tier holding a copy of the Rate follows the Rate in both regimes: no warning", () => {
    expect(tiersAboveRate({ pricePerUnit: 30, priceTier2: 30, packAuto: 0b10 }, none)).toEqual([]);
  });

  it("a tier the row typed is never warned on (the row said so)", () => {
    expect(tiersAboveRate({ pricePerUnit: 30, priceTier2: 40 }, new Set(["priceTier2"]))).toEqual(
      [],
    );
  });
});
