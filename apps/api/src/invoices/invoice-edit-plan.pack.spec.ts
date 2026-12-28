import { buildEditedLines, matchEditLines, type StoredEditRow } from "./invoice-edit-plan";

/** W-3345: a line sold as a count records its pack. A size a person sends replaces it, exactly as on a line that held none. */
const row = (over: Record<string, unknown> = {}): StoredEditRow => ({
  id: "row-1",
  invoiceId: "inv-1",
  productId: "prod-1",
  description: "Widget",
  qty: 10,
  unitPrice: 60,
  discount: 0,
  taxRate: 0,
  subtotal: 600,
  boxes: null,
  pieces: null,
  unitsPerBox: 24,
  promoFreeUnits: null,
  notes: null,
  orderItemId: null,
  trackedCategoryId: null,
  trackedSubcategoryId: null,
  categoryTaxAmount: 0,
  categoryTaxType: null,
  categoryTaxRate: null,
  categoryPriceIncludesTax: null,
  ...over,
});
const LEVY = {
  trackedCategoryId: "cat",
  categoryTaxType: "EXCISE_PER_UNIT",
  categoryTaxRate: 0.1,
  categoryPriceIncludesTax: false,
};
const TWO_OF_12 = { qty: 24, boxes: 2, pieces: 0 };

function edit(sent: object, stored: StoredEditRow) {
  const items = [{ id: "row-1", productId: "prod-1", unitPrice: 60, ...sent }] as any[];
  const [line] = buildEditedLines({
    items,
    stored: [stored],
    matches: matchEditLines(items, [stored]),
    productMap: new Map([["prod-1", { id: "prod-1", unitsPerBox: 12 }]]),
    categoryMap: new Map(),
    clampFreeUnits: (free: number | undefined) => free ?? 0,
    warn: jest.fn(),
  } as any);
  return line;
}

describe("W-3345: editing a bill line that was sold as a count", () => {
  it.each([
    ["2 boxes of 12", TWO_OF_12, { qty: 24, boxes: 2, unitsPerBox: 12, subtotal: 120 }],
    ["2 boxes, pack 12", { ...TWO_OF_12, unitsPerBox: 12 }, { boxes: 2, unitsPerBox: 12 }],
    ["7 with pack 12", { qty: 7, unitsPerBox: 12 }, { qty: 7, boxes: null, unitsPerBox: 12 }],
  ])("sold at 24, sent as %s: saves at 12 and is in the history", (_name, sent, want) => {
    const line = edit(sent, row());
    expect(line.data).toMatchObject(want);
    expect(line.attestedPack).toBe(12);
    // the same figures as a line that held no pack
    expect(line.data).toEqual(edit(sent, row({ unitsPerBox: null })).data);
  });

  it("a size that contradicts itself, a line stored as boxes and a named unit are refused as before", () => {
    expect(() => edit({ ...TWO_OF_12, unitsPerBox: 24 }, row())).toThrow();
    expect(() => edit(TWO_OF_12, row({ qty: 48, boxes: 2, pieces: 0 }))).toThrow(/re-pack/);
    expect(() => edit(TWO_OF_12, row({ unitLabel: "Case" }))).toThrow(/re-pack/);
  });

  it("a count alone keeps the pack it was sold in, and its per-piece tax reads it", () => {
    const line = edit({ qty: 7 }, row({ ...LEVY, categoryTaxAmount: 24 }));
    expect(line.data).toMatchObject({ qty: 7, unitsPerBox: 24, categoryTaxAmount: 16.8 });
    expect(line.attestedPack).toBeUndefined();
  });
});
