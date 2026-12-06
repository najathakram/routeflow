/**
 * B1580 BETA fail (#4872, d22a776aec): with flag.units_prices_v2 ON, a Rate change previewed the moved tiers as the new Rate
 * while update() stores them blank (0, Auto). The preview must pass the flag the way update() does and list what is stored.
 */
import * as familyPrice from "../products/family-price";
import { updatePriceLadder } from "./import-price-ladder";

jest.mock("../products/family-price", () => ({
  ...jest.requireActual("../products/family-price"),
  ownRetailTierMoves: jest.fn(),
}));
const moves = familyPrice.ownRetailTierMoves as jest.Mock;

const existing = {
  id: "v1",
  parentProductId: "f1",
  pricePerUnit: "30.00",
  priceTier2: "25.00",
  priceTier3: "0.00",
  priceTier4: "0.00",
  priceTier5: "0.00",
  packAuto: null,
};
const run = (flagged?: boolean) =>
  updatePriceLadder({} as never, {
    tenantId: "t1",
    existing,
    changes: { pricePerUnit: "22.00" },
    typed: new Set(["pricePerUnit"]),
    regroup: false,
    flagged,
  });

describe("updatePriceLadder passes the units flag to the tier moves (B1580 BETA)", () => {
  beforeEach(() => moves.mockReset());

  it("flag on: the move is asked with flagged true, and the preview lists the stored 0.00 (Auto)", async () => {
    moves.mockImplementation(async (_db, i) => ({ priceTier3: i.flagged ? "0" : "22.00" }));
    const { moved } = await run(true);
    expect(moves.mock.calls[0][1].flagged).toBe(true); // before: always false
    expect(moved.priceTier3.to).toBe(0); // before: 22 over a stored 0.00
  });

  it("flag off: unchanged, the preview lists the new Rate", async () => {
    moves.mockImplementation(async (_db, i) => ({ priceTier3: i.flagged ? "0" : "22.00" }));
    const { moved } = await run(false);
    expect(moves.mock.calls[0][1].flagged).toBe(false);
    expect(moved.priceTier3.to).toBe(22);
  });
});
