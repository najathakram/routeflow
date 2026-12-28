import {
  auditAttestedPacks,
  buildEditedLines,
  matchEditLines,
  type StoredEditRow,
} from "./invoice-edit-plan";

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

function edit(sent: object, stored: StoredEditRow, soldPacks?: Map<string, number>) {
  const items = [{ id: "row-1", productId: "prod-1", unitPrice: 60, ...sent }] as any[];
  const [line] = buildEditedLines({
    items,
    stored: [stored],
    matches: matchEditLines(items, [stored]),
    productMap: new Map([["prod-1", { id: "prod-1", unitsPerBox: 12 }]]),
    categoryMap: new Map(),
    soldPacks,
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

  it("replaces it only where the order line can follow: otherwise the disagreement is refused as before", () => {
    const typed = (sold?: number) =>
      edit(
        { qty: 7, unitsPerBox: 12 },
        row({ orderItemId: "oi1" }),
        new Map(sold ? [["oi1", sold]] : []),
      );
    expect(typed(24).data).toMatchObject({ qty: 7, unitsPerBox: 12 });
    for (const sold of [undefined, 1]) expect(() => typed(sold)).toThrow(/disagrees/);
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

  it.each([
    ["price changed, the bill holds a pack set after the sale", { unitPrice: 6 }, 1, 1],
    ["a count of 7", { qty: 7 }, 1, 0.7],
    ["a typed 24 wins", { qty: 7, unitsPerBox: 24 }, 1, 16.8],
    ["sold in packs of 12: the bill's own size, as before", { unitPrice: 6 }, 12, 24],
    ["not known: the bill's own size, as before", { unitPrice: 6 }, null, 24],
  ])("W-3068: 10 singles, %s", (_name, sent, sold, tax) => {
    const stored = row({ ...LEVY, categoryTaxAmount: 1, orderItemId: "oi1" });
    const line = edit({ qty: 10, ...sent }, stored, new Map(sold ? [["oi1", sold]] : []));
    expect(line.data.categoryTaxAmount).toBe(tax);
  });

  it("W-3068: a size typed for singles is in the history and empties the order line's pack", async () => {
    const stored = row({ orderItemId: "oi1" });
    const tx = { auditLog: { create: jest.fn() }, orderItem: { updateMany: jest.fn() } };
    const save = (sent: object) =>
      auditAttestedPacks(tx, "t1", "inv-1", [edit(sent, stored, new Map([["oi1", 1]]))]);
    await save({ qty: 7 });
    expect(tx.orderItem.updateMany).not.toHaveBeenCalled();
    await save({ qty: 7, unitsPerBox: 24 });
    expect(tx.auditLog.create).toHaveBeenCalledTimes(1);
    expect(tx.orderItem.updateMany.mock.calls).toEqual([
      [
        {
          where: { id: { in: ["oi1"] }, tenantId: "t1", packAtSale: 1 },
          data: { packAtSale: null },
        },
      ],
    ]);
  });
});
