import { summarizeByFamily } from "@routeflow/pricing";
import { editTotalsLines } from "./edit-totals-lines";

// W-2719: the Edit invoice form as counted lines.
const fam = { key: "fam", name: "Acme Pod" };
const count = (lines: ReturnType<typeof editTotalsLines>) =>
  summarizeByFamily(lines, () => fam).map((r) => [r.headline, r.detail]);
const form = (over: object) => ({
  productId: "p1",
  description: "",
  unitPrice: 2,
  qty: 1,
  ...over,
});

describe("editTotalsLines", () => {
  it("a locked line keeps its stored split and qty; its loose pieces add to another line's", () => {
    const lines = editTotalsLines(
      [
        form({ id: "a", qty: 25, unitsPerBox: 10, locked: true, storedBoxes: 2, storedPieces: 5 }),
        form({ productId: "p2", qty: 5 }),
      ],
      [],
    );
    expect(lines[0]).toMatchObject({ qty: 25, boxes: 2, pieces: 5, unitsPerBox: 10 });
    expect(count(lines)).toEqual([["2 boxes · 10 pcs", null]]); // 5 loose here, 5 more on p2
  });

  it("a new charge is not goods, as on New invoice", () => {
    const fee = form({ productId: null, description: "Delivery fee", charge: true });
    expect(editTotalsLines([fee], [])).toEqual([]);
  });

  it("the blank first row is not counted", () => {
    const blank = form({ productId: null, unitPrice: 0 });
    expect(editTotalsLines([blank, form({ qty: 3 })], [])).toHaveLength(1);
  });

  it("a sent sale's unit line counts its pieces", () => {
    const [line] = editTotalsLines(
      [form({ id: "a", qty: 2, unitLabel: "Case" })],
      [{ id: "a", productId: "p1", unitLabel: "Case", unitsPerBox: 12 }],
    );
    expect(line).toMatchObject({ unitLabel: "Case", boxes: 2, qty: 24, unitsPerBox: 12 });
  });

  // an untouched line counts from its stored row: the form drops what the row knows
  const box = { unit: "box", unitsPerBox: 10 };
  const cases = { id: "a", productId: "p1", unitLabel: "Case", unitsPerBox: 12, boxes: 2, qty: 24 };
  const two = form({ id: "a", qty: 2, unitLabel: "Case" });

  it("a part-delivered Case line keeps its loose pieces: 5 cases 8 pcs, not 5 cases", () => {
    const part = { ...cases, id: "b", boxes: 3, pieces: 8, qty: 44 };
    const items = [two, form({ id: "b", qty: 3, unitLabel: "Case" })];
    expect(count(editTotalsLines(items, [cases, part]))).toEqual([["5 cases · 8 pcs", null]]);
    // changed, it counts from the form
    const changed = [two, form({ id: "b", qty: 4, unitLabel: "Case" })];
    expect(count(editTotalsLines(changed, [cases, part]))).toEqual([["6 cases", null]]);
  });

  it("an unsplit box line whose product is no longer boxed: 5 boxes (50 pcs), not 23 pcs", () => {
    const rows = [
      { id: "a", productId: "p1", qty: "20", boxes: 2, pieces: 0, unitsPerBox: 10, product: box },
      { id: "b", productId: "p1", qty: "3", unitsPerBox: 10, product: { unit: "box" } },
    ];
    const items = [form({ id: "a", qty: 20, unitsPerBox: 10 }), form({ id: "b", qty: 3 })];
    expect(count(editTotalsLines(items, rows))).toEqual([["5 boxes", null]]);
  });

  // W-3746: another unit picked for a stored line; a second line holds 2 boxes, a box holds 12
  const boxRow = (n: number) => ({
    id: "a",
    productId: "p1",
    qty: 12 * n,
    boxes: n,
    pieces: 0,
    unitsPerBox: 12,
  });
  const caseRow = { ...boxRow(2), unitLabel: "Case" };
  const caseOf144 = { qty: 1, unitLabel: "Case", unitFactor: 144 };
  it.each([
    ["1 Box to 1 Case of 144", boxRow(1), caseOf144, ["2 boxes · 1 case", null], 144],
    [
      "2 Cases to 1 Box",
      caseRow,
      { qty: 12, unitsPerBox: 12, sellBy: "case" },
      ["36 pcs", "3 boxes"],
      12,
    ],
    ["3 Boxes to 1 Case of 144", boxRow(3), caseOf144, ["2 boxes · 1 case", null], 144],
  ])("%s counts the unit picked", (_n, stored, now, words, pieces) => {
    const other = form({ id: "b", qty: 24, unitsPerBox: 12 });
    const lines = editTotalsLines([form({ id: "a", ...now }), other], [stored]);
    expect(count(lines)).toEqual([words]);
    expect(lines[0]!.qty).toBe(pieces);
  });

  it("an old Case line with no count reads as its pieces: 4.5 cases, not 32", () => {
    const old = { id: "b", productId: "p1", unitLabel: "Case", unitsPerBox: 12, qty: 30 };
    const items = [two, form({ id: "b", qty: 30, unitLabel: "Case" })];
    const shown = count(editTotalsLines(items, [cases, old]));
    expect(shown).toEqual(count([cases, old]));
    expect(JSON.stringify(shown)).not.toContain("32 cases");
  });
});
