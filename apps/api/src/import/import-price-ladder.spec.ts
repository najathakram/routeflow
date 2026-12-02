/**
 * B1580 / S19b: the products preview's "tier left above the Rate" warning reads each pack tier the way the price grid and
 * the units_prices_v2 resolver do (buildLadderView): a blank, 0 or Auto-flagged cell follows the Rate, so it is never
 * "above" it. Only a tier somebody set can be.
 */
import { tiersAboveRate } from "./import-price-ladder";

describe("tiersAboveRate (B1580): the grid's reading of each pack tier", () => {
  const none = new Set<string>();

  it("a set tier above the new Rate warns, naming the tier and both figures (guard)", () => {
    expect(tiersAboveRate({ pricePerUnit: 30, priceTier2: 40 }, none)).toEqual([
      "Price Tier 2 will be 40.00, above the Rate 30.00",
    ]);
  });

  it("a blank or 0 tier follows the Rate: no warning (guard)", () => {
    expect(tiersAboveRate({ pricePerUnit: 30, priceTier2: null, priceTier3: 0 }, none)).toEqual([]);
  });

  it("an Auto tier (its packAuto bit set) holding a stale number follows the Rate: no warning", () => {
    // packAuto bit 1 = Tier 2 is Auto; 40.00 is the number materialized at the old Rate (SA-795 P8).
    // getTierPrice read the raw 40.00: "Price Tier 2 will be 40.00, above the Rate 30.00".
    expect(tiersAboveRate({ pricePerUnit: 30, priceTier2: 40, packAuto: 0b10 }, none)).toEqual([]);
  });

  it("a tier the row typed is never warned on (the row said so)", () => {
    expect(tiersAboveRate({ pricePerUnit: 30, priceTier2: 40 }, new Set(["priceTier2"]))).toEqual(
      [],
    );
  });
});
