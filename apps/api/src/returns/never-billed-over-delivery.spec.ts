import { freezeNeverBilled, overDeliveryLeft } from "./never-billed-split";

const line = (qty: number, deliveredQty: number, id = "L1") => ({
  id,
  productId: "P",
  qty,
  deliveredQty,
  status: "DELIVERED",
});
/** the delivered basis: Σ counted evidence per line (a line with no row is absent) */
const counted = (rows: Record<string, number>) => ({
  hasMutations: true,
  byLineId: new Map(Object.entries(rows)),
});

describe("W-2146 O1e: counted over-delivery pool", () => {
  it("is counted minus ordered, in pieces, less what live returns froze", () => {
    const b = counted({ L1: 160 });
    expect(overDeliveryLeft([line(23, 160)], [], () => 1, b).get("P")).toBe(137);
    const frozen = [{ productId: "P", neverBilledQty: 100, pieces: 100 }];
    expect(overDeliveryLeft([line(23, 160)], frozen, () => 1, b).get("P")).toBe(37);
  });

  it("boxed: 15 boxes counted at qty 10 is 60 pieces at a pack of 12", () => {
    expect(overDeliveryLeft([line(10, 15)], [], () => 12, counted({ L1: 15 })).get("P")).toBe(60);
  });

  it("is zero on an exact line, and absent for a product with no pack", () => {
    expect(overDeliveryLeft([line(160, 160)], [], () => 1, counted({ L1: 160 })).get("P")).toBe(0);
    expect(overDeliveryLeft([line(23, 160)], [], () => null, counted({ L1: 160 })).has("P")).toBe(
      false,
    );
  });

  it("a REFUSED-only line (counted 0) is 0; delivered 8 plus substituted 4 at qty 10 is 2 over", () => {
    expect(overDeliveryLeft([line(10, 0)], [], () => 1, counted({ L1: 0 })).get("P")).toBe(0);
    expect(overDeliveryLeft([line(10, 12)], [], () => 1, counted({ L1: 12 })).get("P")).toBe(2);
  });

  it("key-present trap: a no-evidence line 23/160 has the key at 0, so a 137 pool still takes 0 for 23", () => {
    const basis = counted({});
    const lines = [line(23, 160)];
    expect(overDeliveryLeft(lines, [], () => 1, basis).get("P")).toBe(0);
    expect(overDeliveryLeft(lines, [], () => 1, basis).has("P")).toBe(true);
    const take = freezeNeverBilled(
      [{ id: "i", productId: "P", qty: 23 }],
      lines,
      basis,
      [],
      { byLine: new Map([["L1", 23]]), unattributed: new Map() },
      new Map(),
      new Map(),
      () => 1,
      true,
    ).get("i");
    expect(take).toBe(0);
  });

  it("mixed lines of one product: no-evidence 23/160 plus counted 50 at qty 40 caps at 10", () => {
    const lines = [line(23, 160, "X"), line(40, 50, "Y")];
    expect(overDeliveryLeft(lines, [], () => 1, counted({ Y: 50 })).get("P")).toBe(10);
  });

  it("freeze: counted 40 at qty 30, 50 off the shelf: a non-driver takes the 10 extras, a driver the whole pool", () => {
    const run = (over: boolean) =>
      freezeNeverBilled(
        [{ id: "i", productId: "P", qty: 25 }],
        [line(30, 40)],
        counted({ L1: 40 }),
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

  it("known limit (master, R3 = A): a driver take of 23 on the stamped no-evidence 23/160 line is gap first, 23 frozen", () => {
    const take = freezeNeverBilled(
      [{ id: "i", productId: "P", qty: 23 }],
      [line(23, 160)],
      counted({}),
      [],
      { byLine: new Map([["L1", 23]]), unattributed: new Map() },
      new Map(),
      new Map(),
      () => 1,
      false,
    ).get("i");
    expect(take).toBe(23);
  });
});
