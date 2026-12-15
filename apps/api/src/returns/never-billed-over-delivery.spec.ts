import { freezeNeverBilled, overDeliveryLeft } from "./never-billed-split";

const line = (qty: number, deliveredQty: number, id = "L1") => ({
  id,
  productId: "P",
  qty,
  deliveredQty,
  status: "DELIVERED",
});

describe("W-2146 O1: over-delivery pool", () => {
  it("is delivered minus ordered, in pieces, less what live returns froze", () => {
    expect(overDeliveryLeft([line(23, 160)], [], () => 1).get("P")).toBe(137);
    expect(overDeliveryLeft([line(2, 3)], [], () => 12).get("P")).toBe(12);
    const frozen = [{ productId: "P", neverBilledQty: 100, pieces: 100 }];
    expect(overDeliveryLeft([line(23, 160)], frozen, () => 1).get("P")).toBe(37);
  });

  it("is zero on a short-billed or exact line and absent for a product with no pack", () => {
    expect(overDeliveryLeft([line(160, 160)], [], () => 1).get("P")).toBe(0);
    expect(overDeliveryLeft([line(23, 160)], [], () => null).has("P")).toBe(false);
  });

  it("freeze: ordered 30, delivered 40, 50 off the shelf: a non-driver takes the 10 extras, a driver the whole pool", () => {
    const run = (over: boolean) =>
      freezeNeverBilled(
        [{ id: "i", productId: "P", qty: 25 }],
        [line(30, 40)],
        { byLine: new Map(), unattributed: new Map() } as any,
        [],
        { byLine: new Map([["L1", 20]]), unattributed: new Map() },
        new Map([["P", 50]]),
        new Map(),
        () => 1,
        over,
      ).get("i");
    expect(run(true)).toBe(10);
    expect(run(false)).toBe(25);
  });
});
