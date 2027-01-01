import {
  buildEditedPOLine,
  buildPOLine,
  derivedCaseCost,
  keepsStoredCost,
  keptCaseCost,
  poLineValueOf,
} from "./po-line";

describe("buildPOLine: a case line's total comes from the ENTERED case cost", () => {
  it("1,000 cases of 12 at $11.00 total exactly $11,000.00 (the per-piece route gave $11,000.40)", () => {
    const line = buildPOLine({ packSize: 12, caseCost: 11, cases: 1000 });
    expect(line.totalCost).toBe(11000);
    expect(line.qtyOrdered).toBe(12000);
    expect(line.unitCost).toBe(0.9167); // costing only, 4 dp
    expect(line.packSize).toBe(12);
    expect(line.caseCost).toBe(11);
    // the regression this replaces: pieces x the rounded per-piece cost
    expect(12000 * 0.9167).toBeCloseTo(11000.4, 6);
    expect(line.totalCost).not.toBe(11000.4);
  });

  it("the per-piece cost is NEVER multiplied back into the total", () => {
    for (const cases of [1, 7, 333, 1000, 12345]) {
      const line = buildPOLine({ packSize: 12, caseCost: 11, cases });
      expect(line.totalCost).toBe(Math.round(11 * cases * 100) / 100);
    }
  });

  it("loose pieces are prorated by the pack: 5 cases + 6 pieces of 12 at $11.00 = $60.50", () => {
    const line = buildPOLine({ packSize: 12, caseCost: 11, cases: 5, loosePieces: 6 });
    expect(line.qtyOrdered).toBe(66);
    expect(line.totalCost).toBe(60.5);
  });

  it("an awkward split rounds ONCE, at the end: 1 case + 5 pieces of 12 at $11.00 = 15.58", () => {
    expect(buildPOLine({ packSize: 12, caseCost: 11, cases: 1, loosePieces: 5 }).totalCost).toBe(
      15.58,
    );
  });

  it("loose pieces at or above the pack roll into cases", () => {
    const line = buildPOLine({ packSize: 12, caseCost: 11, cases: 1, loosePieces: 12 });
    expect(line.qtyOrdered).toBe(24);
    expect(line.totalCost).toBe(22);
  });

  it("derives the per-piece cost at 4 dp (11 / 12 = 0.9167, 24 / 24 = 1)", () => {
    expect(buildPOLine({ packSize: 12, caseCost: 11, cases: 1 }).unitCost).toBe(0.9167);
    expect(buildPOLine({ packSize: 24, caseCost: 24, cases: 1 }).unitCost).toBe(1);
    expect(buildPOLine({ packSize: 7, caseCost: 10, cases: 1 }).unitCost).toBe(1.4286);
  });

  it("a case cost with cents-and-fractions is honoured exactly (4 dp in, 2 dp out)", () => {
    expect(buildPOLine({ packSize: 12, caseCost: 11.0004, cases: 1000 }).totalCost).toBe(11000.4);
    expect(buildPOLine({ packSize: 6, caseCost: 3.3333, cases: 3 }).totalCost).toBe(10);
  });

  it("refuses inputs no valid line can have", () => {
    expect(() => buildPOLine({ packSize: 1, caseCost: 5, cases: 1 })).toThrow(RangeError);
    expect(() => buildPOLine({ packSize: 12.5, caseCost: 5, cases: 1 })).toThrow(RangeError);
    expect(() => buildPOLine({ packSize: 12, caseCost: -1, cases: 1 })).toThrow(RangeError);
    expect(() => buildPOLine({ packSize: 12, caseCost: 5, cases: 1.5 })).toThrow(RangeError);
    expect(() => buildPOLine({ packSize: 12, caseCost: 5, cases: 1, loosePieces: -2 })).toThrow(
      RangeError,
    );
    expect(() => buildPOLine({ packSize: 12, caseCost: Number.NaN, cases: 1 })).toThrow(RangeError);
  });
});

describe("buildPOLine: a per-piece line (packSize null)", () => {
  it("total = roundMoney(qty x unitCost), packSize and caseCost null", () => {
    const line = buildPOLine({ qtyOrdered: 12000, unitCost: 0.9167 });
    expect(line).toEqual({
      qtyOrdered: 12000,
      unitCost: 0.9167,
      totalCost: 11000.4,
      packSize: null,
      caseCost: null,
    });
  });

  it("decimal-unit quantities keep 3 dp", () => {
    expect(buildPOLine({ qtyOrdered: 2.5, unitCost: 4 }).totalCost).toBe(10);
    expect(buildPOLine({ qtyOrdered: 1.2345, unitCost: 1 }).qtyOrdered).toBe(1.235);
  });

  it("refuses negative or non-finite input", () => {
    expect(() => buildPOLine({ qtyOrdered: -1, unitCost: 1 })).toThrow(RangeError);
    expect(() => buildPOLine({ qtyOrdered: 1, unitCost: Number.NaN })).toThrow(RangeError);
  });
});

describe("derivedCaseCost: a stored row is shown as stored, honestly", () => {
  it("0.9167 x 12 = 11.0004 (not masked to 11.00)", () => {
    expect(derivedCaseCost(0.9167, 12)).toBe(11.0004);
  });

  it("a whole-cent case cost round-trips (1 x 24 = 24; 2.5 x 4 = 10)", () => {
    expect(derivedCaseCost(1, 24)).toBe(24);
    expect(derivedCaseCost(2.5, 4)).toBe(10);
  });

  it("a missing or invalid pack returns the per-piece cost unchanged", () => {
    expect(derivedCaseCost(0.9167, 1)).toBe(0.9167);
    expect(derivedCaseCost(0.9167, 0)).toBe(0.9167);
  });
});

describe("derivedCaseCost from the exact total (a NEW row reads back what was typed)", () => {
  it("a NEW exact row (1,000 cases stored at $11,000.00, unitCost 0.9167) reads back 11, not 11.0004", () => {
    expect(derivedCaseCost(0.9167, 12, { totalCost: 11000, qtyOrdered: 12000 })).toBe(11);
  });

  it("an OLD drifted row (total 11,000.40) reads back the honest 11.0004", () => {
    expect(derivedCaseCost(0.9167, 12, { totalCost: 11000.4, qtyOrdered: 12000 })).toBe(11.0004);
  });

  it("a row with loose pieces derives from total x pack / pieces (60.50 over 66 pieces of 12 = 11)", () => {
    expect(derivedCaseCost(0.9167, 12, { totalCost: 60.5, qtyOrdered: 66 })).toBe(11);
  });

  it("no stored total (or a zero one) falls back to unitCost x packSize", () => {
    expect(derivedCaseCost(0.9167, 12)).toBe(11.0004);
    expect(derivedCaseCost(0.9167, 12, { totalCost: null, qtyOrdered: 12000 })).toBe(11.0004);
    expect(derivedCaseCost(0.9167, 12, { totalCost: 0, qtyOrdered: 12000 })).toBe(11.0004);
  });
});

/**
 * W-1756 (SA-1556): a form shows a stored case line at the case cost derived from its 2 dp total and sends
 * that figure back. With a loose piece the derived figure is not the one typed (13.33 x 3 / 4 = 9.9975, not 10), so
 * rebuilding the line from it moved the stored per-piece cost on a save that changed nothing. `keepsStoredCost` says
 * when the sent case cost is just the stored row read back; the server then keeps the stored cost.
 */
describe("keepsStoredCost: a case cost read back from the stored row is not an edit (W-1756)", () => {
  // a row as buildPOLine stored it
  const stored = (caseCost: number, packSize: number, cases: number, loosePieces = 0) =>
    buildPOLine({ packSize, caseCost, cases, loosePieces });

  it("keepsStoredCost: case cost 10, pack 3, 1 box + 1 loose, form case cost 9.9975, pack unchanged", () => {
    const row = stored(10, 3, 1, 1);
    expect([row.unitCost, row.totalCost, row.qtyOrdered]).toEqual([3.3333, 13.33, 4]);
    const shown = derivedCaseCost(row.unitCost, 3, row);
    expect(shown).toBe(9.9975);
    expect(keepsStoredCost(row, { packSize: 3, caseCost: shown })).toBe(true);
    // the drift it stops: rebuilding from the shown figure stores 3.3325
    expect(buildPOLine({ packSize: 3, caseCost: shown, cases: 1, loosePieces: 1 }).unitCost).toBe(
      3.3325,
    );
  });

  it("keepsStoredCost: case cost 11, pack 12, 2 boxes + 1 loose, form case cost 11.0016", () => {
    const row = stored(11, 12, 2, 1);
    expect([row.unitCost, row.totalCost, row.qtyOrdered]).toEqual([0.9167, 22.92, 25]);
    expect(derivedCaseCost(row.unitCost, 12, row)).toBe(11.0016);
    expect(keepsStoredCost(row, { packSize: 12, caseCost: 11.0016 })).toBe(true);
    expect(
      buildPOLine({ packSize: 12, caseCost: 11.0016, cases: 2, loosePieces: 1 }).unitCost,
    ).toBe(0.9168);
  });

  it("case cost 11, pack 12, 2 boxes, no loose piece still round-trips", () => {
    const row = stored(11, 12, 2);
    expect(derivedCaseCost(row.unitCost, 12, row)).toBe(11);
    expect(keepsStoredCost(row, { packSize: 12, caseCost: 11 })).toBe(true);
    expect(buildPOLine({ packSize: 12, caseCost: 11, cases: 2 }).unitCost).toBe(0.9167);
  });

  it("a typed case cost, a changed pack or a row with no total is never kept", () => {
    const row = stored(10, 3, 1, 1);
    expect(keepsStoredCost(row, { packSize: 3, caseCost: 10 })).toBe(false); // typed: 10 is not 9.9975
    expect(keepsStoredCost(row, { packSize: 4, caseCost: 9.9975 })).toBe(false);
    // no stored total: the read-back is unitCost x pack (9.9999), and only that figure is kept
    expect(keepsStoredCost({ ...row, totalCost: null }, { packSize: 3, caseCost: 9.9999 })).toBe(
      true,
    );
    expect(keepsStoredCost({ ...row, totalCost: null }, { packSize: 3, caseCost: 9.9975 })).toBe(
      false,
    );
  });

  it("REG-W-1756-NULL-PACK: a row with no stored pack is read back at the sent pack", () => {
    const row = { ...stored(10, 3, 1, 1), packSize: null };
    expect(keepsStoredCost(row, { packSize: 3, caseCost: 9.9975 })).toBe(true);
    expect(keepsStoredCost(row, { packSize: 3, caseCost: 9.9976 })).toBe(false);
    expect(keepsStoredCost(row, { packSize: 1, caseCost: 9.9975 })).toBe(false);
    expect(keepsStoredCost(row, { packSize: 3.5, caseCost: 9.9975 })).toBe(false);
  });

  it("exact at 4 dp: a sent figure that rounds to the read-back is the read-back", () => {
    const row = stored(10, 3, 1, 1);
    expect(keepsStoredCost(row, { packSize: 3, caseCost: 9.99750000001 })).toBe(true);
    expect(keepsStoredCost(row, { packSize: 3, caseCost: 9.9976 })).toBe(false);
  });
});

/**
 * W-1756 (SA-1556 c1, SA-B 7296901810): when a kept-cost line's quantity changes, its new total is built at case cost
 * K: the total-derived case cost when it reproduces the stored per-piece cost (exact for every whole-box row), else
 * the per-piece cost x pack. Never per-piece x pieces.
 */
describe("keptCaseCost: the case cost a kept line's new quantity is built at (SA-1556 c1)", () => {
  const row = (unitCost: number, packSize: number, totalCost: number, qtyOrdered: number) => ({
    unitCost,
    packSize,
    totalCost,
    qtyOrdered,
  });
  const totalsAt = (k: number, pack: number) =>
    [2, 10, 1001].map((cases) => buildPOLine({ packSize: pack, caseCost: k, cases }).totalCost);

  it.each([
    ["1 box + 1 loose of 3", row(3.3333, 3, 13.33, 4), 9.9999, [20, 100, 10009.9]],
    ["2 boxes of 3", row(3.3333, 3, 20, 6), 10, [20, 100, 10010]],
    ["1,000 cases of 12", row(0.9167, 12, 11000, 12000), 11, [22, 110, 11011]],
    ["2 + 1 loose of 12", row(0.9167, 12, 22.92, 25), 11.0004, [22, 110, 11011.4]],
    ["an older drifted row", row(0.9167, 12, 11000.4, 12000), 11.0004, [22, 110, 11011.4]],
  ])(
    "%s: K and the totals at 2 / 10 / 1,001 boxes match SA-B's executed table",
    (_n, r, k, totals) => {
      expect(keptCaseCost(r)).toBe(k);
      expect(totalsAt(keptCaseCost(r), r.packSize)).toEqual(totals);
    },
  );

  it("with no stored total, K is the per-piece cost x pack at 4 dp", () => {
    expect(keptCaseCost({ unitCost: 3.3333, packSize: 3, totalCost: null, qtyOrdered: 4 })).toBe(
      9.9999,
    );
  });
});

describe("poLineValueOf: the value of part of a received line (W-1482 B)", () => {
  it("prorates a case line from its total: 2 of 12 pieces at 60.00 is 10.00", () => {
    expect(poLineValueOf({ totalCost: 60, qtyOrdered: 12, unitCost: 5, packSize: 12 }, 2)).toBe(10);
  });
  it("does not re-round the 4 dp piece cost: 0.9167 x 12 is 11.0004 but the entered total is 11.00", () => {
    expect(
      poLineValueOf({ totalCost: 11, qtyOrdered: 12, unitCost: 0.9167, packSize: 12 }, 12),
    ).toBe(11);
  });
  it("a per-piece line is qty x unit cost, rounded", () => {
    expect(poLineValueOf({ totalCost: 36, qtyOrdered: 6, unitCost: 6, packSize: null }, 2)).toBe(
      12,
    );
  });
  it("W-3632: a plain piece line never takes its rate from a rounded total, nor from a missing one", () => {
    const pieces = { totalCost: 0.46, qtyOrdered: 3, unitCost: 0.1517, packSize: null };
    expect(poLineValueOf(pieces, 2)).toBe(0.3); // from the total it would be 0.31
    expect(poLineValueOf({ ...pieces, totalCost: 0 }, 2)).toBe(0.3);
  });
  it("zero or negative quantity is 0", () => {
    expect(poLineValueOf({ totalCost: 36, qtyOrdered: 6, unitCost: 6, packSize: null }, 0)).toBe(0);
  });
});

describe("buildEditedPOLine: the one kept-line rule for the server save and the web check and preview (W-1756)", () => {
  // 1 box + 1 loose of 3 at $10.00 a case: stored 3.3333 a piece, total 13.33; read back as 9.9975
  const row = { unitCost: 3.3333, packSize: 3, totalCost: 13.33, qtyOrdered: 4 };
  const sent = (cases: number, loosePieces: number, caseCost = 9.9975) => ({
    packSize: 3,
    caseCost,
    cases,
    loosePieces,
  });

  it("an untouched line is the stored row", () => {
    expect(buildEditedPOLine(sent(1, 1), row)).toMatchObject({
      unitCost: 3.3333,
      totalCost: 13.33,
    });
  });
  it("a kept line grown to 1,001 boxes totals 10,009.90 and keeps the entered case cost to send back", () => {
    expect(buildEditedPOLine(sent(1001, 0), row)).toMatchObject({
      unitCost: 3.3333,
      totalCost: 10009.9,
      caseCost: 9.9975,
    });
  });
  it.each([null, 1])(
    "a row that stored pack %s keeps it, at any quantity, until its cost is typed",
    (packSize) => {
      // 10 at 48.00: pieces or boxes, nobody said; the form shows it at the product's box of 24
      const unstated = { unitCost: 48, packSize, totalCost: 480, qtyOrdered: 10 };
      const asShown = { packSize: 24, caseCost: 1152, cases: 0 };
      expect(buildEditedPOLine({ ...asShown, loosePieces: 10 }, unstated)).toMatchObject(unstated);
      expect(buildEditedPOLine({ ...asShown, loosePieces: 12 }, unstated)).toMatchObject({
        ...unstated,
        ...{ qtyOrdered: 12, totalCost: 576 },
      });
      expect(buildEditedPOLine({ packSize: 24, caseCost: 48, cases: 10 }, unstated)).toMatchObject({
        packSize: 24,
        unitCost: 2,
        totalCost: 480,
        qtyOrdered: 240,
      });
    },
  );

  it("no stored row, or a typed case cost, is built as entered", () => {
    expect(buildEditedPOLine(sent(1001, 0), null).totalCost).toBe(10007.5);
    expect(buildEditedPOLine(sent(1, 1, 12), row)).toMatchObject({ unitCost: 4, totalCost: 16 });
  });
});
