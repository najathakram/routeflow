import type { TrackedCategory } from "@/lib/api/tracked-categories";
import type { LineItemState } from "./edit-body";
import { lineLevy } from "./line-levy";

/** W-3746: the category tax in the form's total is the one the save writes. */
type Stored = NonNullable<Parameters<typeof lineLevy>[2]>;
const percent = {
  trackedCategoryId: "cat",
  categoryTaxType: "PERCENT_OF_SALE" as const,
  categoryTaxRate: "0.1",
  categoryPriceIncludesTax: false,
};
const perPiece = {
  ...percent,
  categoryTaxType: "EXCISE_PER_UNIT" as const,
  categoryTaxRate: "0.5",
};
const row = (over: object = {}): Stored => ({
  id: "a",
  productId: "p1",
  description: "Tea",
  qty: 10,
  unitPrice: 20,
  subtotal: 200,
  categoryTaxAmount: "20",
  ...percent,
  ...over,
});
const form = (over: object = {}): LineItemState => ({
  key: "a",
  id: "a",
  productId: "p1",
  description: "Tea",
  qty: 10,
  unitPrice: 20,
  taxRate: 0,
  discount: 0,
  ...over,
});
const priced = (over: object = {}) => ({ unitPrice: 20, qty: 10, discount: 0, ...over });
const today = (over: object) =>
  ({
    id: "cat",
    taxType: "PERCENT_OF_SALE",
    rate: "0.2",
    priceIncludesTax: false,
    ...over,
  }) as TrackedCategory;

it("a new price is taxed at the line's own rate, not today's", () => {
  expect(lineLevy(form(), priced({ unitPrice: 18 }), row(), today({}))).toBe(18);
});

it("a line as stored keeps its stored amount, whatever the rate would give", () => {
  expect(lineLevy(form(), priced(), row({ categoryTaxAmount: "19.99" }))).toBe(19.99);
});

it("a tax per piece counts the pieces of a box and of a Case", () => {
  const boxed = row({ ...perPiece, qty: 24, boxes: 2, pieces: 0, unitsPerBox: 12 });
  const three = priced({ qty: 36, boxes: 3, pieces: 0, unitsPerBox: 12 });
  expect(lineLevy(form({ qty: 36, unitsPerBox: 12 }), three, boxed)).toBe(18);
  const cases = row({ ...perPiece, qty: 24, boxes: 2, unitsPerBox: 12, unitLabel: "Case" });
  const was = { unitLabel: "Case", storedLine: cases };
  expect(lineLevy(form({ ...was, qty: 3 }), priced({ qty: 3 }), cases)).toBe(18);
  // sold by the pallet of 120 from now on
  const pallet = form({ unitLabel: "Pallet", unitFactor: 120, qty: 1 });
  expect(lineLevy(pallet, priced({ qty: 1 }), cases)).toBe(60);
});

it("loose pieces of an untouched Case line count once", () => {
  const stored = row({
    ...perPiece,
    qty: 32,
    boxes: 2,
    pieces: 8,
    unitsPerBox: 12,
    unitLabel: "Case",
  });
  const split = priced({ qty: 32, boxes: 2, pieces: 8, unitsPerBox: 12, unitPrice: 30 });
  expect(lineLevy(form({ unitLabel: "Case", qty: 2, storedLine: stored }), split, stored)).toBe(16);
});

it("a new line, or an old one without a rate, takes today's rate; an unread rate keeps the stored amount", () => {
  const added = form({ id: undefined, trackedCategoryId: "cat" });
  expect(lineLevy(added, priced(), undefined, today({}))).toBe(40);
  expect(lineLevy(added, priced(), undefined)).toBe(0);
  const old = row({ categoryTaxType: null, categoryTaxRate: null });
  expect(lineLevy(form(), priced({ unitPrice: 18 }), old, today({}))).toBe(36);
  expect(lineLevy(form(), priced({ unitPrice: 18 }), old)).toBe(20);
});

it("no category, no tax", () => {
  expect(lineLevy(form({ id: undefined }), priced(), undefined, undefined)).toBe(0);
});

it.each([
  // [what, the mark on the stored line, count, price, tax]; live shows the same, from the 4 it stored
  ["6 at 14.00", 4, 6, 14, 2.4],
  ["24 at 3.40", 4, 24, 3.4, 9.6],
  ["20 at the same price", 4, 20, 3.5, 2],
  ["24 at 3.40, the product's size was once really 1", undefined, 24, 3.4, 2.4],
])("W-3985: 24 single pieces at 3.50, then %s", (_what, packAtNewPrice, qty, unitPrice, tax) => {
  const sold = { ...perPiece, categoryTaxRate: "0.1", categoryTaxAmount: "2.4" };
  const singles = { qty: 24, unitPrice: 3.5, subtotal: 84, unitsPerBox: 1, packAtNewPrice };
  const typed = { qty, unitPrice };
  expect(lineLevy(form(typed), priced(typed), row({ ...sold, ...singles }))).toBe(tax);
});
