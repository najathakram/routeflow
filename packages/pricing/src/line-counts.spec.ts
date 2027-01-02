import {
  formatInvoiceLineCounts,
  formatLineCounts,
  formatLineWord,
  formatUnitCounts,
  summarizeByFamily,
  boxesIfUnclear,
  summarizeLineCounts,
  type CountableLine,
} from "./line-counts";

const text = (lines: CountableLine[]) => formatLineCounts(summarizeLineCounts(lines));

// W-1185: boxes and pieces are never added; a named unit counts in its own word.
describe("summarizeLineCounts / formatLineCounts", () => {
  it("boxed lines keep boxes and pieces apart, never 10 and never 54", () => {
    const lines: CountableLine[] = [
      { qty: 36, boxes: 3, pieces: 0, unitsPerBox: 12 },
      { qty: 16, boxes: 1, pieces: 4, unitsPerBox: 12 },
      { qty: 2, unit: "each" },
    ];
    const c = summarizeLineCounts(lines);
    expect(c.lines).toBe(3);
    expect(c.boxes).toBe(4);
    expect(c.pieces).toBe(6);
    expect(c.byUnit).toEqual([
      { word: "box", count: 4 },
      { word: "pc", count: 6 },
    ]);
    expect(formatLineCounts(c)).toBe("3 lines · 4 boxes · 6 pcs");
    expect(formatUnitCounts(c)).toBe("4 boxes · 6 pcs");
  });

  it("a named Case line counts cases, not 24 pcs and not 2 boxes", () => {
    const lines = [{ qty: 24, boxes: 2, pieces: 0, unitsPerBox: 12, unitLabel: "Case" }];
    const c = summarizeLineCounts(lines);
    expect(c.boxes).toBe(0);
    expect(c.pieces).toBe(0);
    expect(c.byUnit).toEqual([{ word: "case", count: 2 }]);
    expect(text(lines)).toBe("1 line · 2 cases");
  });

  it("a named Pallet line counts pallets", () => {
    expect(text([{ qty: 96, boxes: 2, pieces: 0, unitsPerBox: 48, unitLabel: "Pallet" }])).toBe(
      "1 line · 2 pallets",
    );
  });

  it("a named line with no safe count falls back to qty", () => {
    expect(text([{ qty: 5, unitLabel: "Case" }])).toBe("1 line · 5 cases");
  });

  it("an unboxed bottle line counts bottles (qty is the bottle count)", () => {
    expect(text([{ qty: 6, product: { unit: "bottle" } }])).toBe("1 line · 6 bottles");
    expect(text([{ qty: 6, unit: "bottle" }])).toBe("1 line · 6 bottles");
  });

  it("a generic each line merges into pcs, a box-like unit into boxes", () => {
    expect(
      text([
        { qty: 2, unit: "each" },
        { qty: 1, boxes: null, pieces: 3 },
      ]),
    ).toBe("2 lines · 5 pcs");
    expect(text([{ qty: 3, unit: "Box" }])).toBe("1 line · 3 boxes");
    expect(text([{ qty: 3 }])).toBe("1 line · 3 pcs");
  });

  it("a till line uses the product's own pack and base words", () => {
    expect(
      text([
        { qty: 13, boxes: 1, pieces: 1, unitsPerBox: 12, packLabel: "Case", baseLabel: "Can" },
      ]),
    ).toBe("1 line · 1 case · 1 can");
    expect(
      text([
        { qty: 26, boxes: 2, pieces: 2, unitsPerBox: 12, packLabel: "Case", baseLabel: "Can" },
      ]),
    ).toBe("1 line · 2 cases · 2 cans");
  });

  it("generic pack and base labels fall back to the default words", () => {
    expect(text([{ qty: 13, boxes: 1, pieces: 1, packLabel: "Box", baseLabel: "Piece" }])).toBe(
      "1 line · 1 box · 1 pc",
    );
  });

  it("singulars: 1 box + 1 pc", () => {
    expect(text([{ qty: 13, boxes: 1, pieces: 1, unitsPerBox: 12 }])).toBe("1 line · 1 box · 1 pc");
  });

  it("empty list and a zero-qty line both read 0 lines", () => {
    expect(text([])).toBe("0 lines");
    expect(formatUnitCounts(summarizeLineCounts([]))).toBe("");
    expect(text([{ qty: 0, unit: "each" }])).toBe("0 lines");
    expect(text([{ qty: 0, boxes: 0, pieces: 0 }])).toBe("0 lines");
    expect(summarizeLineCounts([{ qty: 0 }])).toEqual({
      lines: 0,
      boxes: 0,
      pieces: 0,
      byUnit: [],
    });
  });

  it("a zero-qty line is not counted among lines", () => {
    expect(
      text([
        { qty: 0, unit: "each" },
        { qty: 2, unit: "each" },
      ]),
    ).toBe("1 line · 2 pcs");
  });

  it("a fraction shows at most 3 decimals, trailing zeros dropped", () => {
    expect(text([{ qty: 1.5, unit: "kg" }])).toBe("1 line · 1.5 kg");
    expect(text([{ qty: 0.3333, unit: "kg" }])).toBe("1 line · 0.333 kg");
    expect(
      text([
        { qty: 2.5, unit: "lb" },
        { qty: 0.5, unit: "lb" },
      ]),
    ).toBe("2 lines · 3 lb");
  });

  it("reads Decimal-as-string quantities", () => {
    expect(text([{ qty: "12.000", boxes: "2.000", pieces: "0.000" }])).toBe("1 line · 2 boxes");
  });

  it("orders boxes first, named units in line-order-free tiers, pcs last", () => {
    const c = summarizeLineCounts([
      { qty: 6, unit: "each" },
      { qty: 2, unit: "bottle" },
      { qty: 24, boxes: 2, pieces: 0, unitsPerBox: 12, unitLabel: "Case" },
      { qty: 12, boxes: 1, pieces: 0, unitsPerBox: 12 },
      { qty: 1, unit: "dozen" },
    ]);
    expect(c.byUnit.map((u) => u.word)).toEqual(["box", "case", "bottle", "dozen", "pc"]);
    expect(formatLineCounts(c)).toBe("5 lines · 1 box · 2 cases · 2 bottles · 1 dozen · 6 pcs");
  });

  it("a pack word prints before the piece word it holds, never alphabetical across tiers", () => {
    expect(text([{ qty: 13, boxes: 1, pieces: 1, packLabel: "Carton", baseLabel: "Bottle" }])).toBe(
      "1 line · 1 carton · 1 bottle",
    );
    expect(text([{ qty: 13, boxes: 1, pieces: 1, packLabel: "Tray", baseLabel: "Bar" }])).toBe(
      "1 line · 1 tray · 1 bar",
    );
  });

  it("keys are compared lower-case", () => {
    expect(
      text([
        { qty: 1, unit: "Bottle" },
        { qty: 2, unit: "bottle" },
      ]),
    ).toBe("2 lines · 3 bottles");
  });

  it("a box-labelled named line merges with boxed lines", () => {
    expect(
      text([
        { qty: 24, boxes: 2, unitsPerBox: 12, unitLabel: "Box" },
        { qty: 12, boxes: 1 },
      ]),
    ).toBe("2 lines · 3 boxes");
  });

  // Moved from apps/web/lib/order-qty-summary.test.ts (F03 / F19): "Total quantity 42" added 3
  // cases and 6 bottles into one unitless number.
  it("3 cases (36 pcs stored) + 6 bottles reads per unit, never 42", () => {
    expect(
      formatUnitCounts(
        summarizeLineCounts([
          { qty: 36, boxes: 3, pieces: 0 },
          { qty: 6, product: { unit: "bottle" } },
        ]),
      ),
    ).toBe("3 boxes · 6 bottles");
  });

  it("loose pieces merge with plain each-lines under the piece word", () => {
    expect(
      formatUnitCounts(
        summarizeLineCounts([
          { qty: 16, boxes: 1, pieces: 4 },
          { qty: 2, product: { unit: "each" } },
        ]),
      ),
    ).toBe("1 box · 6 pcs");
  });

  it("one unit alone, and the empty order", () => {
    expect(formatUnitCounts(summarizeLineCounts([{ qty: 1, product: { unit: "case" } }]))).toBe(
      "1 case",
    );
    expect(formatUnitCounts(summarizeLineCounts([]))).toBe("");
  });

  it("a named unit line (Pallet) keeps its own label, lower-case", () => {
    expect(
      formatUnitCounts(
        summarizeLineCounts([
          // Real stored shape (unit-line-build.ts): boxes = count, pieces = 0, qty = count x factor.
          { qty: 96, boxes: 2, pieces: 0, unitsPerBox: 48, unitLabel: "Pallet" },
        ]),
      ),
    ).toBe("2 pallets");
  });
});

describe("formatLineWord", () => {
  it("agrees with the number", () => {
    expect(formatLineWord(0)).toBe("0 lines");
    expect(formatLineWord(1)).toBe("1 line");
    expect(formatLineWord(12)).toBe("12 lines");
  });
});

describe("formatInvoiceLineCounts", () => {
  it("counts a plain line in its own selling unit, a named line in its own word", () => {
    const items = [
      { qty: 6, boxes: null, pieces: null, unitLabel: null, product: { unit: "bottle" } },
      {
        qty: 24,
        boxes: 2,
        pieces: 0,
        unitsPerBox: 12,
        unitLabel: "Case",
        product: { unit: "can" },
      },
    ];
    expect(formatInvoiceLineCounts(items)).toBe("2 lines · 2 cases · 6 bottles");
    expect(formatInvoiceLineCounts(items)).toBe(text(items));
  });

  // W-1185 fix 3 (selling unit): the live product.unit names a plain line; baseLabel is not read.
  it("a plain line counts in product.unit: box, bag, kg", () => {
    expect(formatInvoiceLineCounts([{ qty: 1, product: { unit: "box" } }])).toBe("1 line · 1 box");
    expect(formatInvoiceLineCounts([{ qty: 1, product: { unit: "bag" } }])).toBe("1 line · 1 bag");
    expect(formatInvoiceLineCounts([{ qty: 1.5, product: { unit: "kg" } }])).toBe(
      "1 line · 1.5 kg",
    );
    expect(formatInvoiceLineCounts([{ qty: 2, unit: "bottle" }])).toBe("1 line · 2 bottles");
  });

  it("a manual line (no product) or a generic unit word counts as pieces", () => {
    expect(formatInvoiceLineCounts([{ qty: 4 }])).toBe("1 line · 4 pcs");
    expect(formatInvoiceLineCounts([{ qty: 4, product: { unit: "each" } }])).toBe("1 line · 4 pcs");
    expect(formatInvoiceLineCounts([{ qty: 4, product: null, baseLabel: "Piece" }])).toBe(
      "1 line · 4 pcs",
    );
  });

  it("an issued plain line's baseLabel is not read: product.unit wins", () => {
    expect(formatInvoiceLineCounts([{ qty: 1, baseLabel: "bar", product: { unit: "box" } }])).toBe(
      "1 line · 1 box",
    );
    // No unit to read: baseLabel is still not the word, so the generic piece word.
    expect(formatInvoiceLineCounts([{ qty: 6, baseLabel: "Bottle" }])).toBe("1 line · 6 pcs");
  });

  it("orders pack words before other words, alphabetical within a tier, whatever the line order", () => {
    const box = { qty: 1, product: { unit: "box" } };
    const named = { qty: 12, boxes: 1, pieces: 0, unitsPerBox: 12, unitLabel: "Case" };
    const bag = { qty: 1, product: { unit: "bag" } };
    const piece = { qty: 2 };
    const want = "4 lines · 1 box · 1 case · 1 bag · 2 pcs";
    for (const lines of [
      [box, named, bag, piece],
      [piece, bag, named, box],
      [named, piece, box, bag],
    ]) {
      expect(text(lines)).toBe(want);
      expect(formatInvoiceLineCounts(lines)).toBe(want);
    }
  });

  it("matches the builder's own count for the same lines (parity)", () => {
    const lines = [
      { qty: 1, product: { unit: "box" } },
      { qty: 12, boxes: 1, pieces: 0, unitsPerBox: 12, unitLabel: "Case" },
      { qty: 1, product: { unit: "bag" } },
    ];
    expect(formatInvoiceLineCounts(lines)).toBe("3 lines · 1 box · 1 case · 1 bag");
    expect(formatInvoiceLineCounts(lines)).toBe(text(lines));
  });

  // W-1185 fix round 2 (MUST): the bare number in the qty column is pieces by default.
  it("three plain lines with no unit keep their quantity", () => {
    expect(formatInvoiceLineCounts([{ qty: 10 }, { qty: 5 }, { qty: 3 }])).toBe("3 lines · 18 pcs");
  });

  it("two boxed lines plus one plain line read boxes then pieces", () => {
    expect(
      formatInvoiceLineCounts([
        { qty: 12, boxes: 1, pieces: 0, unitsPerBox: 12 },
        { qty: 12, boxes: 1, pieces: 0, unitsPerBox: 12 },
        { qty: 1 },
      ]),
    ).toBe("3 lines · 2 boxes · 1 pc");
  });

  // W-1185 fix round 2 (SHOULD 2): a named unit with no safe count never reads qty as the count.
  it("a named unit with no safe count and a real factor counts the line only", () => {
    expect(
      formatInvoiceLineCounts([{ qty: 30, boxes: null, unitsPerBox: 12, unitLabel: "Case" }]),
    ).toBe("1 line");
  });

  it("a named unit with no safe count and factor 1 or none reads qty", () => {
    expect(formatInvoiceLineCounts([{ qty: 4, unitsPerBox: 1, unitLabel: "Each" }])).toBe(
      "1 line · 4 pcs",
    );
    expect(formatInvoiceLineCounts([{ qty: 4, unitsPerBox: null, unitLabel: "Case" }])).toBe(
      "1 line · 4 cases",
    );
  });

  it("a boxed line reads the frozen pack and base words, as the till does", () => {
    expect(
      formatInvoiceLineCounts([
        {
          qty: 13,
          boxes: 1,
          pieces: 1,
          packLabel: "Case",
          baseLabel: "Can",
          product: { unit: "x" },
        },
      ]),
    ).toBe("1 line · 1 case · 1 can");
  });

  // W-1185 fix 1 (F2): the NSF bounce fee is a system line, not goods.
  it("a system line (the NSF bounce fee) is not counted", () => {
    expect(
      formatInvoiceLineCounts([
        { qty: 3, boxes: 3, pieces: 0 },
        { qty: 1, boxes: null, pieces: null, systemKind: "NSF_FEE" },
      ]),
    ).toBe("1 line · 3 boxes");
    expect(formatInvoiceLineCounts([{ qty: 1, systemKind: "NSF_FEE" }])).toBe("0 lines");
  });
});

// W-1185 fix 1 (F1): every bucket key is singular, so a tenant's plural spelling folds in.
describe("singular bucket keys", () => {
  it("an already-plural named label reads as its singular for one", () => {
    expect(text([{ qty: 1, unitLabel: "Cases" }])).toBe("1 line · 1 case");
    expect(text([{ qty: 1, unitLabel: "Pallets" }])).toBe("1 line · 1 pallet");
  });

  it("Case and Cases share one bucket", () => {
    expect(
      text([
        { qty: 24, boxes: 2, unitsPerBox: 12, unitLabel: "Case" },
        { qty: 12, boxes: 1, unitsPerBox: 12, unitLabel: "Cases" },
      ]),
    ).toBe("2 lines · 3 cases");
  });

  it("plural pack, base and unit words fold into the same words", () => {
    expect(text([{ qty: 1, boxes: 0, pieces: 1, baseLabel: "Cans" }])).toBe("1 line · 1 can");
    expect(text([{ qty: 1, unit: "Bottles" }])).toBe("1 line · 1 bottle");
    expect(text([{ qty: 3, unit: "pc." }])).toBe("1 line · 3 pcs");
    expect(text([{ qty: 2, unit: "Pieces" }])).toBe("1 line · 2 pcs");
    expect(text([{ qty: 2, unit: "Units" }])).toBe("1 line · 2 pcs");
    expect(text([{ qty: 2, boxes: 2, packLabel: "Boxes" }])).toBe("1 line · 2 boxes");
    expect(text([{ qty: 2, unit: "Boxes" }])).toBe("1 line · 2 boxes");
  });

  it("singularises ies, ch/sh/x/z + es and leaves ss and invariant words alone", () => {
    expect(text([{ qty: 2, unit: "Candies" }])).toBe("1 line · 2 candies");
    expect(text([{ qty: 1, unit: "Candies" }])).toBe("1 line · 1 candy");
    expect(text([{ qty: 1, unit: "Batches" }])).toBe("1 line · 1 batch");
    expect(text([{ qty: 1, unit: "Glass" }])).toBe("1 line · 1 glass");
    expect(text([{ qty: 2, unit: "Dozen" }])).toBe("1 line · 2 dozen");
    expect(text([{ qty: 2, unit: "Gross" }])).toBe("1 line · 2 gross");
    expect(text([{ qty: 2, unit: "kg" }])).toBe("1 line · 2 kg");
  });

  it("keeps a two-letter abbreviation whole", () => {
    expect(text([{ qty: 1, unit: "CS" }])).toBe("1 line · 1 cs");
    expect(text([{ qty: 3, unit: "CS" }])).toBe("1 line · 3 cs");
  });
});

// W-1185 fix 1 (F8): a quantity shows up to 3 decimals, like the qty column.
describe("fraction precision", () => {
  it("a small fraction is not rounded to 0, a 3-dp one is kept", () => {
    expect(text([{ qty: 0.004, unit: "kg" }])).toBe("1 line · 0.004 kg");
    expect(text([{ qty: 0.333, unit: "kg" }])).toBe("1 line · 0.333 kg");
    expect(text([{ qty: 1.25, unit: "kg" }])).toBe("1 line · 1.25 kg");
  });
});

// W-2719: one row per product family; boxes and pieces stay apart, the total is stored qty.
describe("summarizeByFamily", () => {
  type L = CountableLine & { fam?: { key: string; name: string } | null };
  const pod = { key: "f1", name: "Acme Pod" };
  const boxed = (qty: number, boxes: number, pieces: number, pack = 10, fam = pod): L => ({
    qty,
    boxes,
    pieces,
    unitsPerBox: pack,
    fam,
  });
  const single = (qty: number, over: Partial<L> = {}): L => ({
    qty,
    fam: pod,
    product: { unit: "each", unitsPerBox: null },
    ...over,
  });
  const rows = (lines: L[]) =>
    summarizeByFamily(lines, (l) => l.fam).map((r) => [r.name, r.headline, r.detail]);

  it("sums stored qty across flavors; the charge is its own last row", () => {
    const lines = [boxed(20, 2, 0), boxed(5, 0, 5), boxed(6, 1, 0, 6), { qty: 1, fam: null } as L];
    expect(rows(lines)).toEqual([
      ["Acme Pod", "31 pcs", "3 boxes · 5 pcs"],
      ["Other lines", "1 line", null],
    ]);
  });

  it("W-2703: lines with no product are counted as lines, never as pieces", () => {
    const pods = [boxed(20, 2, 0), boxed(5, 0, 5)];
    const charge = { qty: 1, fam: null } as L;
    const typed = { qty: 3, unit: "kg", fam: null } as L;
    expect(rows([...pods, charge])[1]).toEqual(["Other lines", "1 line", null]);
    expect(rows([...pods, charge, typed])[1]).toEqual(["Other lines", "2 lines", null]);
  });

  it("12 + 8 + 5 single scans on a pack of 10 is 25", () => {
    const lines = [boxed(12, 1, 2), boxed(8, 0, 8), boxed(5, 0, 5)];
    expect(rows(lines)).toEqual([["Acme Pod", "25 pcs", "1 box · 15 pcs"]]);
    expect(rows([single(12), single(13)])).toEqual([["Acme Pod", "25 pcs", null]]);
  });

  it("shows words only when a line is not surely in pieces", () => {
    const cases: L = { qty: 2, unitLabel: "Case", fam: pod };
    expect(rows([boxed(10, 1, 0), cases])).toEqual([["Acme Pod", "1 box · 2 cases", null]]);
    const kg = (qty: number) => single(qty, { product: { unit: "kg", unitsPerBox: null } });
    expect(rows([kg(1), kg(1.5)])).toEqual([["Acme Pod", "2.5 kg", null]]);
    const old = single(3, { product: { unit: "each", unitsPerBox: 10 } });
    // boxed now, no split: 3 boxes or 3 pcs?
    expect(rows([old, boxed(10, 1, 0)])).toEqual([["Acme Pod", "2 lines", null]]);
  });

  it("a renamed piece word totals in that word, on a draft and once issued", () => {
    const draft = [boxed(20, 2, 0), boxed(5, 0, 5)];
    const issued = draft.map((l) => ({ ...l, baseLabel: "Can" }));
    expect(rows(draft)).toEqual([["Acme Pod", "25 pcs", "2 boxes · 5 pcs"]]);
    expect(rows(issued)).toEqual([["Acme Pod", "25 cans", "2 boxes · 5 cans"]]);
    const mixed = [draft[0], issued[1]];
    expect(rows(mixed)).toEqual([["Acme Pod", "2 boxes · 5 cans", null]]);
    expect(rows([draft[1], issued[1]])).toEqual([["Acme Pod", "5 cans · 5 pcs", null]]);
  });

  it("a line with a quantity but an empty split leaves its row without a total", () => {
    expect(rows([single(1), single(2), boxed(7, 0, 0)])).toEqual([["Acme Pod", "3 lines", null]]);
  });

  it("a many-piece unit named like a piece leaves its row without a total; a real single one counts", () => {
    const twelve: L = { qty: 36, boxes: 3, unitsPerBox: 12, unitLabel: "Unit", fam: pod };
    expect(rows([twelve, single(4)])).toEqual([["Acme Pod", "2 lines", null]]);
    expect(rows([{ ...twelve, unitsPerBox: undefined }, single(4)])).toEqual([
      ["Acme Pod", "2 lines", null],
    ]);
    const each: L = { qty: 1, boxes: 1, unitsPerBox: 1, unitLabel: "Each", fam: pod };
    expect(rows([each, single(4)])).toEqual([["Acme Pod", "5 pcs", null]]);
  });

  it("a locked unit line with no safe count leaves its row without a total", () => {
    const locked: L = { qty: 30, unitsPerBox: 12, unitLabel: "Case", fam: pod };
    const two: L = { qty: 24, boxes: 2, unitsPerBox: 12, unitLabel: "Case", fam: pod };
    expect(rows([two, locked])).toEqual([["Acme Pod", "2 lines", null]]);
    expect(rows([two, two])).toEqual([["Acme Pod", "4 cases", null]]);
  });

  // W-2719 R-4461: singles sold before the product was boxed, its unit word changed to "box" since.
  it("a bare line reads as boxes only when the line itself was packed", () => {
    const old = single(3, { product: { unit: "box", unitsPerBox: 10 } });
    expect(rows([old, boxed(10, 1, 0)])).toEqual([["Acme Pod", "2 lines", null]]);
    const sold = single(3, { unitsPerBox: 10, product: { unit: "box", unitsPerBox: 10 } });
    expect(rows([sold, boxed(10, 1, 0)])).toEqual([["Acme Pod", "4 boxes", null]]);
  });

  // R-4456: three more lines that gave a wrong total.
  it("a bare line packed when sold has no total, though the product is no longer boxed", () => {
    expect(rows([boxed(20, 2, 0), single(1, { unitsPerBox: 10 })])).toEqual([
      ["Acme Pod", "2 lines", null],
    ]);
  });

  it("a bare line of a boxed product has no total, whatever its unit word is", () => {
    const bottle = single(1, { product: { unit: "bottle", unitsPerBox: 10 } });
    expect(rows([boxed(20, 2, 0), bottle])).toEqual([["Acme Pod", "2 lines", null]]);
  });

  it("a piece-named unit counts only when it is known to hold one", () => {
    const unit = (over: Partial<L>): L => ({ qty: 3, unitLabel: "Unit", fam: pod, ...over });
    expect(rows([unit({ unitsPerBox: 12 }), single(4)])).toEqual([["Acme Pod", "2 lines", null]]);
    expect(rows([unit({ unitFactor: 12 }), single(4)])).toEqual([["Acme Pod", "2 lines", null]]);
    expect(rows([unit({}), single(4)])).toEqual([["Acme Pod", "2 lines", null]]);
    expect(rows([unit({ unitFactor: 1 }), single(4)])).toEqual([["Acme Pod", "7 pcs", null]]);
  });

  it("groups by id, not name; unknown family or no family of two hides the block", () => {
    const other = { key: "f2", name: "Acme Pod" };
    expect(rows([single(1), single(2), single(3, { fam: other })])).toEqual([
      ["Acme Pod", "3 pcs", null],
      ["Acme Pod", "3 pcs", null],
    ]);
    expect(rows([single(1), single(2), single(3, { fam: undefined })])).toEqual([]);
    expect(rows([single(1), single(2, { fam: other }), { qty: 1, fam: null } as L])).toEqual([]);
    // a system line or an emptied row never blanks the block
    const fee: L = { qty: 1, systemKind: "NSF_FEE", fam: undefined };
    expect(rows([single(1), single(2), fee, single(0, { fam: undefined })])).toHaveLength(1);
  });

  describe("W-2719: an unclear line takes the total off its own row only", () => {
    const bar = { key: "f2", name: "Acme Bar" };
    const packOf1 = (qty: number, now: number | null = 5) =>
      single(qty, { unitsPerBox: 1, product: { unit: "box", unitsPerBox: now } });

    it("the other products keep their totals, and the marked row says so", () => {
      const lines = [boxed(20, 2, 0), boxed(5, 0, 5), single(3, { unitsPerBox: 10, fam: bar })];
      const out = summarizeByFamily(lines, (l) => l.fam);
      expect(out.map((r) => [r.name, r.headline, r.lines, r.unclear])).toEqual([
        ["Acme Pod", "25 pcs", 2, undefined],
        ["Acme Bar", "1 line", 1, true],
      ]);
    });

    it("lines all sold in packs of 1 add their Qty column up", () => {
      expect(rows([packOf1(3), packOf1(5)])).toEqual([["Acme Pod", "Qty 8", null]]);
      // one flavor still has no pack: the same column, the same sum
      expect(rows([packOf1(3), packOf1(5, null)])).toEqual([["Acme Pod", "Qty 8", null]]);
      expect(rows([packOf1(3), packOf1(5), boxed(10, 2, 0, 5)])).toEqual([
        ["Acme Pod", "3 lines", null],
      ]);
    });

    it("lines sold in packs of 10 have no sum", () => {
      const bottle = { unitsPerBox: 10, product: { unit: "bottle", unitsPerBox: 10 } };
      expect(rows([single(3, bottle), single(2, bottle)])).toEqual([["Acme Pod", "2 lines", null]]);
    });

    it("an unclear line with no product is one of the Other lines", () => {
      const typed = single(3, { unitsPerBox: 10, fam: null });
      const out = summarizeByFamily([single(1), single(2), typed], (l) => l.fam);
      expect(out.map((r) => [r.name, r.headline, r.unclear])).toEqual([
        ["Acme Pod", "3 pcs", undefined],
        ["Other lines", "1 line", undefined],
      ]);
    });

    it("a product read without a name for its row hides the list", () => {
      const nameless = single(3, { fam: { key: "f3", name: undefined as unknown as string } });
      expect(rows([single(1), single(2), nameless])).toEqual([]);
    });

    it("an unclear line whose family was not read hides the list", () => {
      const unread = single(3, { unitsPerBox: 10, fam: undefined });
      expect(rows([single(1), single(2), unread])).toEqual([]);
    });
  });

  it("the rows add up to the whole count", () => {
    const lines = [boxed(20, 2, 0), boxed(5, 0, 5), single(4, { fam: null })];
    const out = summarizeByFamily(lines, (l) => l.fam);
    expect(out.reduce((s, r) => s + r.lines, 0)).toBe(summarizeLineCounts(lines).lines);
  });
});

// R-4419: a part Case (SA-178) is stored boxes=cases, pieces=loose, unitLabel "Case".
describe("a part-Case line keeps its loose pieces", () => {
  const part = (boxes: number, pieces: number): CountableLine => ({
    qty: boxes * 12 + pieces,
    boxes,
    pieces,
    unitsPerBox: 12,
    unitLabel: "Case",
  });
  const single4: CountableLine = { qty: 4, unit: "each" };
  const fam = { key: "f", name: "Acme Pod" };

  it.each([
    ["1 Case + 5 pcs beside 2 Cases", [part(1, 5), part(2, 0)], "3 cases · 5 pcs"],
    ["5 pcs beside 2 Cases", [part(0, 5), part(2, 0)], "2 cases · 5 pcs"],
    ["5 pcs beside 4 singles", [part(0, 5), single4], "9 pcs"],
    ["5 pcs and 3 pcs", [part(0, 5), part(0, 3)], "8 pcs"],
  ])("Total by product: %s", (_name, lines, want) => {
    expect(summarizeByFamily(lines, () => fam).map((r) => r.headline)).toEqual([want]);
  });

  it("the Items words say the same, and loose pieces are never also read as Cases", () => {
    expect(formatInvoiceLineCounts([part(1, 5), part(2, 0)])).toBe("2 lines · 3 cases · 5 pcs");
    expect(formatInvoiceLineCounts([part(0, 12)])).toBe("1 line · 12 pcs");
  });
});

// W-2776: a line saved with no split of a boxed product (qty 1 = 1 box) next to one with a split.
describe("a bare line of a boxed product (W-2776)", () => {
  const split = { qty: 10, boxes: 1, pieces: 0, unitsPerBox: 10, unit: "each" };
  const soldBare = { qty: 1, unitsPerBox: 10, unit: "each" };
  const packedNow = { qty: 1, product: { unit: "each", unitsPerBox: 10 } };

  it("the invoice's Items row shows the lines only (today 1 box, 1 pc)", () => {
    expect(formatInvoiceLineCounts([split, soldBare])).toBe("2 lines");
    expect(formatInvoiceLineCounts([split, packedNow])).toBe("2 lines");
  });
  it("the order total reads it as boxes, the way its own row does (today 1 box, 1 pc)", () => {
    const read = [split, packedNow].map(boxesIfUnclear);
    expect(formatLineCounts(summarizeLineCounts(read))).toBe("2 lines · 2 boxes");
  });
  it("W-3985: a line with its own 1 counts pieces, also when its product has boxes now", () => {
    const line = { qty: 20, unitsPerBox: 1, product: { unit: "each", unitsPerBox: 6 } };
    expect(boxesIfUnclear(line)).toBe(line);
  });
  it("a clear line is untouched: a pack of 1, a box unit word, a named unit, a split", () => {
    for (const li of [
      { qty: 3, unitsPerBox: 1, unit: "each" },
      { qty: 2, unitsPerBox: 10, unit: "Box" },
      { qty: 2, unitsPerBox: 10, unitLabel: "Case" },
      split,
    ])
      expect(boxesIfUnclear(li)).toBe(li);
  });
});

// W-2776 / W-2719: the joint unclear-line rule.
describe("the unclear-line rule: quantity, the word box, an uncounted quantity (W-2776)", () => {
  const split = { qty: 10, boxes: 1, pieces: 0, unitsPerBox: 10, unit: "each" };

  it("a bare line of quantity 0 does not hide the others' units", () => {
    expect(formatInvoiceLineCounts([split, { qty: 0, unitsPerBox: 10, unit: "each" }])).toBe(
      "1 line · 1 box",
    );
  });
  it('the unit "box" with no saved pack is unclear', () => {
    const relabelled = { qty: 2, product: { unit: "Box", unitsPerBox: 10 } };
    expect(formatInvoiceLineCounts([split, relabelled])).toBe("2 lines");
  });
  it("a quantity nothing counted leaves its row without a total", () => {
    const loose = { qty: 2, unit: "each" };
    const uncounted = { qty: 25, unitsPerBox: 12, unitLabel: "Case" };
    expect(
      summarizeByFamily([loose, loose, uncounted], () => ({ key: "f", name: "Acme" })),
    ).toEqual([
      { key: "f", name: "Acme", lines: 3, headline: "3 lines", detail: null, unclear: true },
    ]);
  });
});
