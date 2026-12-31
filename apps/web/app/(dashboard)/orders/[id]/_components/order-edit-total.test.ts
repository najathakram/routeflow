import type { TrackedCategory } from "@/lib/api/tracked-categories";
import { buildEditItemFromLine, type EditItemState } from "./order-line-edit";
import { orderEditTotals } from "./order-edit-total";

/** W-3683 / W-3668: the total shown before Save is the one the save stores (`editedOrderTotals` on the server). */
type Stored = Parameters<typeof orderEditTotals>[1][number];
const perPiece = {
  trackedCategoryId: "cat",
  categoryTaxType: "EXCISE_PER_UNIT",
  categoryTaxRate: "1.20",
  categoryPriceIncludesTax: false,
} as const;
const percent = {
  ...perPiece,
  categoryTaxType: "PERCENT_OF_SALE",
  categoryTaxRate: "0.1",
} as const;
const noRate = { ...perPiece, categoryTaxType: null, categoryTaxRate: null };

const row = (over: object = {}) =>
  ({
    ...{ id: "a", productId: "p1", product: { id: "p1", name: "Acme tea", unit: "ea" } },
    ...{ qty: 10, unitPrice: 10, subtotal: 100, status: "PENDING" },
    ...over,
  }) as Stored;
const pack = (unitsPerBox: number) => ({ id: "p1", name: "Acme tea", unit: "Box", unitsPerBox });
const added = (over: object = {}) =>
  ({
    ...{ id: "new-1", isNew: true, productId: "p2", productName: "Acme cola", cancelled: false },
    ...{ qty: 5, unitPrice: 10, basePrice: 10 },
    ...over,
  }) as EditItemState;
const today = [
  { id: "cat", taxType: "EXCISE_PER_UNIT", rate: "2", priceIncludesTax: false },
] as TrackedCategory[];
const swap = { substituteProductId: "p2", productId: "p2" };

interface Case {
  row?: object;
  /** What the person changed on the stored line. */
  edit?: Partial<EditItemState> & { priceToday?: number | null };
  add?: EditItemState;
  /** Order discount, shipping, today's reads. */
  o?: object;
  /** The order's stored figures, read by nothing but the old sum. */
  order?: object;
  /** Subtotal, sales tax, category tax, total. */
  is: [number | null, number | null, number, number | null];
}
const ten = { discount: 10 };
const cat12 = { ...perPiece, qty: 10, unitPrice: 6, subtotal: 60, categoryTaxAmount: 12 };

// 3 Cases + 8 pcs is 44, not 40
const oddSplit = {
  ...{ unitLabel: "Case", unitsPerBox: 12, qty: 40, boxes: 3, pieces: 8 },
  ...{ unitPrice: 24, subtotal: 80 },
};

const cases: Record<string, Case> = {
  // order discount
  "no discount": { is: [100, 8.25, 0, 108.25] },
  "10.00 off, PRE_TAX": { order: { tax: 7.43 }, o: ten, is: [100, 7.43, 0, 97.43] },
  "10.00 off, PRE_TAX, raised to 200.00": {
    order: { tax: 7.43 },
    o: ten,
    edit: { qty: 20 },
    is: [200, 15.68, 0, 205.68],
  },
  "10.00 off, LEGACY, raised to 200.00": {
    o: { ...ten, discountBase: "LEGACY_POST_TAX" },
    edit: { qty: 20 },
    is: [200, 16.5, 0, 206.5],
  },
  "10.00 off the order over a line with its own 15.00 off": {
    row: { subtotal: 85 },
    add: added({ qty: 1 }),
    o: ten,
    is: [95, 7.01, 0, 92.01],
  },
  // lines
  "6 at 10.00 with 1 free": {
    row: { qty: 6, subtotal: 50, promoFreeUnits: 1 },
    is: [50, 4.13, 0, 54.13],
  },
  "a price typed over 6 with 1 free: the save gives none free": {
    row: { qty: 6, subtotal: 50, promoFreeUnits: 1 },
    edit: { unitPrice: 9 },
    is: [54, 4.46, 0, 58.46],
  },
  "7 of 6 with 1 free, the price left alone: still 1 free": {
    row: { qty: 6, subtotal: 50, promoFreeUnits: 1 },
    edit: { qty: 7 },
    is: [60, 4.95, 0, 64.95],
  },
  // the save compares a typed price with the stored one, then with the customer's price today
  "typed 9.00, the customer's price today: the free unit stays": {
    row: { qty: 6, subtotal: 50, promoFreeUnits: 1 },
    edit: { unitPrice: 9, priceToday: 9 },
    is: [45, 3.71, 0, 48.71],
  },
  "typed 8.00 while the customer's price is 9.00: none free": {
    row: { qty: 6, subtotal: 50, promoFreeUnits: 1 },
    edit: { unitPrice: 8, priceToday: 9 },
    is: [48, 3.96, 0, 51.96],
  },
  "typed back to the old 10.00: as stored": {
    row: { qty: 6, subtotal: 50, promoFreeUnits: 1 },
    edit: { unitPrice: 10, priceToday: 9 },
    is: [50, 4.13, 0, 54.13],
  },
  "12 made 6 at today's 9.00: 2 free made 1": {
    row: { qty: 12, subtotal: 100, promoFreeUnits: 2 },
    edit: { qty: 6, unitPrice: 9, priceToday: 9 },
    is: [45, 3.71, 0, 48.71],
  },
  "today's price unread: no figure at all": {
    row: { qty: 6, subtotal: 50, promoFreeUnits: 1 },
    edit: { unitPrice: 9, priceToday: null },
    is: [null, null, 0, null],
  },
  "today's price unread, the price as stored": {
    row: { qty: 6, subtotal: 50, promoFreeUnits: 1 },
    edit: { qty: 7, priceToday: null },
    is: [60, 4.95, 0, 64.95],
  },
  "today's price unread, no free units": {
    edit: { unitPrice: 9, priceToday: null },
    is: [90, 7.43, 0, 97.43],
  },
  // what Save sends no quantity or price for stays as stored
  "one line billed 5 at 10.00 and 5 at 8.00, another line added": {
    row: { unitPrice: 8, subtotal: 90 },
    add: added({ qty: 1 }),
    is: [100, 8.25, 0, 108.25],
  },
  "that line, its reason alone changed": {
    row: { unitPrice: 8, subtotal: 90 },
    edit: { overrideReason: "Acme" },
    is: [90, 7.43, 0, 97.43],
  },
  "that line, its count changed": {
    row: { unitPrice: 8, subtotal: 90 },
    edit: { qty: 11 },
    is: [88, 7.26, 0, 95.26],
  },
  "a percent tax on that line follows its stored money": {
    row: { ...percent, unitPrice: 8, subtotal: 90, categoryTaxAmount: 9 },
    add: added({ qty: 1 }),
    is: [100, 8.25, 9, 117.25],
  },
  "a note on a delivered line whose split disagrees sends no count": {
    row: { ...oddSplit, lineEditMode: "CORRECT" },
    edit: { notes: "Acme" },
    is: [80, 6.6, 0, 86.6],
  },
  "a note on that line before delivery sends 3 Cases, saved as 72.00": {
    row: oddSplit,
    edit: { notes: "Acme" },
    is: [72, 5.94, 0, 77.94],
  },
  "a locked line keeps its stored money and pieces": {
    row: {
      ...{ ...perPiece, unitLabel: "Case", unitsPerBox: 12, qty: 8, boxes: 0, pieces: 8 },
      ...{ unitPrice: 24, subtotal: 16, categoryTaxAmount: 9.6 },
    },
    is: [16, 1.32, 9.6, 26.92],
  },
  "a line taken off": {
    row: cat12,
    edit: { cancelled: true },
    add: added(),
    is: [50, 4.13, 0, 54.13],
  },
  "a line added": { add: added(), is: [150, 12.38, 0, 162.38] },
  "a custom line added": {
    add: added({ productId: "", isUnlisted: true }),
    is: [150, 12.38, 0, 162.38],
  },
  // category tax, by the pieces the server counts
  "a category line doubled, 12.00 to 24.00": {
    row: cat12,
    edit: { qty: 20 },
    is: [120, 9.9, 24, 153.9],
  },
  "a category line as stored": { row: cat12, is: [60, 4.95, 12, 76.95] },
  "a percent line at a new price": {
    row: { ...percent, categoryTaxAmount: 10 },
    edit: { unitPrice: 20 },
    is: [200, 16.5, 20, 236.5],
  },
  "whole boxes of 12, 1 made 2": {
    row: {
      ...perPiece,
      product: pack(12),
      qty: 1,
      unitPrice: 24,
      subtotal: 24,
      categoryTaxAmount: 14.4,
    },
    edit: { qty: 2 },
    is: [48, 3.96, 28.8, 80.76],
  },
  "1 box + 6 pieces made 2 boxes": {
    row: {
      ...{ ...perPiece, product: pack(12), qty: 18, boxes: 1, pieces: 6, unitsPerBox: 12 },
      ...{ unitPrice: 24, subtotal: 36, categoryTaxAmount: 21.6 },
    },
    edit: { qty: 24 },
    is: [48, 3.96, 28.8, 80.76],
  },
  "3 Cases + 8 pcs count 44 pieces at a new price": {
    row: {
      ...{ ...perPiece, unitLabel: "Case", unitsPerBox: 12, qty: 44, boxes: 3, pieces: 8 },
      ...{ unitPrice: 24, subtotal: 88, categoryTaxAmount: 52.8 },
    },
    edit: { unitPrice: 30 },
    is: [110, 9.08, 52.8, 171.88],
  },
  "3 Cases + 8 pcs made 4 Cases": {
    row: {
      ...{ ...perPiece, unitLabel: "Case", unitsPerBox: 12, qty: 44, boxes: 3, pieces: 8 },
      ...{ unitPrice: 24, subtotal: 88, categoryTaxAmount: 52.8 },
    },
    edit: { qty: 4 },
    is: [96, 7.92, 57.6, 161.52],
  },
  "sold single, the product boxed since: its pieces are its count": {
    row: {
      ...{ ...perPiece, product: pack(12), qty: 5, boxes: 5, pieces: 0 },
      ...{ unitPrice: 10, subtotal: 50, categoryTaxAmount: 6 },
    },
    edit: { qty: 6 },
    is: [60, 4.95, 7.2, 72.15],
  },
  "no rate stored: today's, as the save stamps it": {
    row: { ...cat12, ...noRate },
    is: [60, 4.95, 20, 84.95],
  },
  "a stored amount without a category is kept": {
    row: { categoryTaxAmount: 4.4 },
    edit: { qty: 20 },
    is: [200, 16.5, 4.4, 220.9],
  },
  "a line added in a category, sold by the Case of 12": {
    add: added({ qty: 1, unitLabel: "Case", unitsPerBox: 12 }),
    o: { products: [{ id: "p2", trackedCategoryId: "cat" }] },
    is: [110, 9.08, 24, 143.08],
  },
  "a category line swapped for a product without one": {
    row: cat12,
    edit: swap,
    is: [60, 4.95, 0, 64.95],
  },
  "a line swapped for a category product": {
    edit: swap,
    o: { products: [{ id: "p2", trackedCategoryId: "cat" }] },
    is: [100, 8.25, 20, 128.25],
  },
  // tax
  "the rate was 8, today 9": { order: { tax: 8 }, o: { taxPercent: 9 }, is: [100, 9, 0, 109] },
  "an exempt customer owes neither tax": {
    row: { ...cat12, ...noRate },
    o: { isTaxExempt: true, categories: undefined },
    is: [60, 0, 0, 60],
  },
  "an order stored at 0.00 is taxed": {
    row: { unitPrice: 0, subtotal: 0 },
    add: added(),
    order: { subtotal: 0, tax: 0 },
    is: [50, 4.13, 0, 54.13],
  },
  "shipping is never taxed": { o: { shipping: 5 }, is: [100, 8.25, 0, 113.25] },
  // a read that is loading or failed: no tax, no total
  "no settings": { o: { taxPercent: undefined }, is: [100, null, 0, null] },
  "no customer": { o: { isTaxExempt: undefined }, is: [100, null, 0, null] },
  "an added line's product unread": {
    add: added(),
    o: { products: [] },
    is: [150, null, 0, null],
  },
  "categories needed and unread": {
    row: { ...cat12, ...noRate },
    o: { categories: undefined },
    is: [60, null, 12, null],
  },
  "categories unread and not needed": {
    row: cat12,
    o: { categories: undefined },
    is: [60, 4.95, 12, 76.95],
  },
};

it.each(Object.entries(cases))("%s", (_name, c) => {
  const line = row(c.row);
  const items = [{ ...buildEditItemFromLine(line), ...c.edit }, ...(c.add ? [c.add] : [])];
  const reads = {
    ...{ discount: 0, discountBase: "PRE_TAX" as const, shipping: 0, taxPercent: 8.25 },
    ...{ isTaxExempt: false, products: [{ id: "p2" }], categories: today },
    order: { subtotal: line.subtotal!, tax: line.subtotal! * 0.0825, ...c.order },
  };
  const t = orderEditTotals(items, [line], { ...reads, ...c.o });
  expect([t.subtotal, t.regularTax, t.categoryTax, t.total]).toEqual(c.is);
});
