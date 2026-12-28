import { costFromLevel, costUnitAsk, savesAs, unitMoneyRows } from "./unit-money";

const boxed = { unit: "case", unitsPerBox: 5, pricePerUnit: 15 };

describe("unitMoneyRows", () => {
  it("a no-unit-rows boxed product has a box row and a piece row", () => {
    const rows = unitMoneyRows(boxed, [], 2.4, 1, { orderUnit: "pack" });
    expect(rows.map((r) => [r.ref, r.factor, r.price, r.cost, r.priceDerived])).toEqual([
      ["pack", 5, 15, 12, false],
      ["base", 1, 3, 2.4, true],
    ]);
    expect(rows[0].margin).toBeCloseTo(0.2);
    expect(rows[1].margin).toBeCloseTo(0.2);
  });

  it("puts the order unit first", () => {
    const rows = unitMoneyRows(boxed, [], 2.4, 1, { orderUnit: "base" });
    expect(rows.map((r) => r.ref)).toEqual(["base", "pack"]);
  });

  it("a legacy piece word never names a pack of more than one", () => {
    const rows = unitMoneyRows({ unit: "each", unitsPerBox: 12, pricePerUnit: 24 }, [], 1);
    expect(rows[0].label).toBe("Box");
    expect(rows[1].label).toBe("Piece");
  });

  it("a jobber product with one piece has one row; no cost leaves cost and margin null", () => {
    const rows = unitMoneyRows({ unit: "each", unitsPerBox: 1, pricePerUnit: 4 }, [], null);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ cost: null, margin: null, price: 4 });
  });

  it("a unit level gets its own cost row", () => {
    const rows = unitMoneyRows(
      boxed,
      [
        {
          id: "u1",
          label: "Inner",
          factorToBase: 2,
          price: null,
          priceTier2: null,
          priceTier3: null,
          priceTier4: null,
          priceTier5: null,
        },
      ],
      2.4,
    );
    expect(rows.map((r) => [r.label, r.cost])).toEqual([
      ["case", 12],
      ["Inner", 4.8],
      ["Piece", 2.4],
    ]);
  });
});

describe("savesAs", () => {
  it("shows the figure that will read back after 4 dp storage", () => {
    expect(savesAs("10.00", 24)).toBe(10);
    expect(savesAs("10.00", 144)).toBe(9.99);
    expect(savesAs("500.00", 960)).toBe(499.97);
  });
  it("costFromLevel converts once", () => expect(costFromLevel("12", 5)).toBe(2.4));
});

describe("costUnitAsk", () => {
  const base = { factor: 5, levelPrice: 15 };
  it("fires both ways", () => {
    expect(costUnitAsk({ ...base, pieceCost: 15, lastReceivePieceCost: 3 })).toEqual({
      asTyped: 15,
      alt: 3,
    });
    expect(costUnitAsk({ ...base, pieceCost: 0.6, lastReceivePieceCost: 3 })).toEqual({
      asTyped: 0.6,
      alt: 3,
    });
    expect(costUnitAsk({ ...base, pieceCost: 2.9, lastReceivePieceCost: 3 })).toBeNull();
  });
  it("without a last bill, asks above the price of one piece", () => {
    expect(costUnitAsk({ ...base, pieceCost: 3 })).toBeNull(); // 15 / 5, exactly the price of one
    expect(costUnitAsk({ ...base, pieceCost: 6 })).toEqual({ asTyped: 6, alt: 1.2 });
    expect(costUnitAsk({ ...base, pieceCost: 12 })).toEqual({ asTyped: 12, alt: 2.4 });
  });
  it("W-3297: asks on a small pack too, where 2x the box price stayed silent", () => {
    expect(costUnitAsk({ factor: 2, levelPrice: 48, pieceCost: 47 })).toEqual({
      asTyped: 47,
      alt: 23.5,
    });
    expect(costUnitAsk({ factor: 2, levelPrice: 10, pieceCost: 9 })).toEqual({
      asTyped: 9,
      alt: 4.5,
    });
  });
  it("compares at 4 dp: a third of 10 is not above itself", () => {
    expect(costUnitAsk({ factor: 3, levelPrice: 10, pieceCost: 3.3333 })).toBeNull();
  });
  it("fires the last-bill sides with no level price (a per-pack write passes none)", () => {
    const noPrice = { factor: 5, lastReceivePieceCost: 3 };
    expect(costUnitAsk({ ...noPrice, pieceCost: 15 })).toEqual({ asTyped: 15, alt: 3 });
    expect(costUnitAsk({ ...noPrice, pieceCost: 0.6 })).toEqual({ asTyped: 0.6, alt: 3 });
    expect(costUnitAsk({ factor: 5, pieceCost: 200 })).toBeNull(); // no price, no bill: nothing to compare
  });
  it("ignores a suspect last bill", () => {
    expect(costUnitAsk({ ...base, pieceCost: 2.4, lastReceivePieceCost: 12 })).toBeNull();
  });
  it("never asks for a one-piece unit", () => {
    expect(costUnitAsk({ pieceCost: 40, factor: 1, levelPrice: 15 })).toBeNull();
  });
});
