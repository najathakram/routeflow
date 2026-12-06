import { rebuildKeptItems, sameAxis, splitKeptItems } from "./kept-invoice-lines";

/** B297 PR4 (R6): a rebuild keeps a line as the SAME InvoiceItem row when its ledger-relevant shape is unchanged. */
const row = (over: Record<string, unknown> = {}) => ({
  id: "ii-1",
  orderItemId: "oi-1",
  productId: "p1",
  description: "Widget",
  qty: { toNumber: () => 12 }, // a Prisma Decimal
  unitPrice: "10.00",
  subtotal: "120.00",
  categoryTaxAmount: "0.60",
  trackedCategoryId: "cat-1",
  trackedSubcategoryId: null,
  boxes: null,
  pieces: null,
  unitsPerBox: null,
  unitLabel: null,
  notes: null,
  ...over,
});
const data = (over: Record<string, unknown> = {}) => ({
  orderItemId: "oi-1",
  productId: "p1",
  description: "Widget",
  qty: 12,
  unitPrice: 10,
  subtotal: 120,
  categoryTaxAmount: 0.6,
  trackedCategoryId: "cat-1",
  trackedSubcategoryId: null,
  boxes: null,
  pieces: null,
  unitsPerBox: null,
  unitLabel: null,
  notes: null,
  ...over,
});

describe("splitKeptItems", () => {
  it("keeps an identical line as the same row, writing nothing", () => {
    const r = splitKeptItems([row()], [data()]);
    expect(r).toEqual({ keepIds: ["ii-1"], updates: [], create: [] });
  });

  it("keeps the row and writes a changed NON-ledger column in place (a note, a description)", () => {
    const d = data({ notes: "leave at the dock", description: "Widget 2" });
    const r = splitKeptItems([row()], [d]);
    expect(r.keepIds).toEqual(["ii-1"]);
    expect(r.updates).toEqual([{ id: "ii-1", data: d }]);
    expect(r.create).toEqual([]);
  });

  it.each([
    ["qty", { qty: 10 }],
    ["subtotal", { subtotal: 100 }],
    ["categoryTaxAmount", { categoryTaxAmount: 0.5 }],
    ["boxes", { boxes: 1 }],
    ["unitsPerBox", { unitsPerBox: 12 }],
    ["trackedCategoryId", { trackedCategoryId: "cat-2" }],
    ["productId", { productId: "p2" }],
  ])("re-creates a line whose %s changed", (_k, change) => {
    const d = data(change);
    const r = splitKeptItems([row()], [d]);
    expect(r).toEqual({ keepIds: [], updates: [], create: [d] });
  });

  it("matches on orderItemId, one row per line, and never keeps a line without provenance", () => {
    const r = splitKeptItems(
      [row(), row({ id: "ii-2", orderItemId: "oi-2" })],
      [data({ orderItemId: "oi-2" }), data({ orderItemId: null })],
    );
    expect(r.keepIds).toEqual(["ii-2"]);
    expect(r.create).toHaveLength(1);
  });

  it("never keeps a line with a nested write (composition components)", () => {
    const d = data({ components: { create: [{ name: "a" }] } });
    expect(splitKeptItems([row()], [d]).create).toEqual([d]);
  });

  it("does not compare against a stored row that was not loaded with the column", () => {
    const partial = { id: "ii-1", orderItemId: "oi-1", qty: 12 };
    expect(splitKeptItems([partial], [data()]).keepIds).toEqual([]);
  });

  it("treats null and undefined as the same empty value, and two Decimals by value", () => {
    const r = splitKeptItems([row({ notes: undefined })], [data({ notes: null })]);
    expect(r.keepIds).toEqual(["ii-1"]);
  });
});

/**
 * B1594 (NEW-A, B1593 decision 2026-12-02): a line the rebuild re-creates under a new id used to leave its credit-note
 * items and return items citing the deleted id, so the credit headroom forgot them. A gone line with exactly ONE
 * successor (same orderItemId) hands both pointers to it; 0 or 2+ successors leave them (IF-2a's uncited rule fails closed).
 */
describe("rebuildKeptItems: B1594, credits and returns follow a re-created line", () => {
  const fakeDb = (rows: Array<Record<string, unknown>>, cited = { cn: 0, ret: 0 }) => ({
    invoiceItem: {
      findMany: jest.fn().mockResolvedValue(rows),
      deleteMany: jest.fn().mockResolvedValue({}),
      update: jest.fn().mockResolvedValue({}),
    },
    creditNoteItem: {
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      count: jest.fn().mockResolvedValue(cited.cn), // B1595 M2: read only when a heir sits on another axis
    },
    returnItem: {
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      count: jest.fn().mockResolvedValue(cited.ret),
    },
  });
  const L1 = row({ id: "L1", orderItemId: "O1", qty: 10, subtotal: "100.00" });
  const M1 = row({ id: "M1", orderItemId: "O2", qty: 10, subtotal: "100.00" });

  it("REG-B1594: a re-created line hands its credit-note items and return items to its one successor (same orderItemId)", async () => {
    const d = fakeDb([L1, M1]);
    const create = await rebuildKeptItems(
      d,
      "inv-1",
      [],
      [
        data({ orderItemId: "O1", qty: 3, subtotal: 30 }),
        data({ orderItemId: "O2", qty: 10, subtotal: 100 }),
      ],
    );
    expect(create).toHaveLength(1);
    const heir = create[0].id as string;
    expect(typeof heir).toBe("string"); // wrong value: undefined (the create carries no id)
    expect(heir).not.toBe("L1");
    expect(d.creditNoteItem.updateMany).toHaveBeenCalledWith({
      where: { invoiceItemId: "L1" },
      data: { invoiceItemId: heir },
    });
    expect(d.returnItem.updateMany).toHaveBeenCalledWith({
      where: { sourceInvoiceItemId: "L1" },
      data: { sourceInvoiceItemId: heir },
    });
    expect(d.creditNoteItem.updateMany).toHaveBeenCalledTimes(1); // M1 is kept: untouched
    expect(d.returnItem.updateMany).toHaveBeenCalledTimes(1);
  });

  it("REG-B1594 guard: a deleted line with no successor, or with two, keeps its pointers", async () => {
    const none = fakeDb([L1, M1]);
    await rebuildKeptItems(
      none,
      "inv-1",
      [],
      [data({ orderItemId: "O2", qty: 10, subtotal: 100 })],
    );
    const two = fakeDb([L1, M1]);
    await rebuildKeptItems(
      two,
      "inv-1",
      [],
      [
        data({ orderItemId: "O1", qty: 3, subtotal: 30 }),
        data({ orderItemId: "O1", qty: 4, subtotal: 40 }),
        data({ orderItemId: "O2", qty: 10, subtotal: 100 }),
      ],
    );
    for (const d of [none, two]) {
      expect(d.creditNoteItem.updateMany).not.toHaveBeenCalled();
      expect(d.returnItem.updateMany).not.toHaveBeenCalled();
    }
  });

  it("REG-B1594 guard: an unchanged line is kept and nothing is re-pointed", async () => {
    const d = fakeDb([L1, M1]);
    const create = await rebuildKeptItems(
      d,
      "inv-1",
      [],
      [
        data({ orderItemId: "O1", qty: 10, subtotal: 100 }),
        data({ orderItemId: "O2", qty: 10, subtotal: 100 }),
      ],
    );
    expect(create).toEqual([]);
    expect(d.creditNoteItem.updateMany).not.toHaveBeenCalled();
    expect(d.returnItem.updateMany).not.toHaveBeenCalled();
  });

  // B1595 M2 (R-1781): a credit note item's qty sits on its line's own axis (boxes on a boxed line, pieces otherwise). A
  // heir on another axis would read 2 cases as 2 pieces, so a cited line that changes axis is refused, never converted.
  const CASES = row({
    id: "L1",
    orderItemId: "O1",
    qty: 10,
    subtotal: "100.00",
    unitsPerBox: 12,
    unitLabel: "case",
  });
  const refuses = { code: "ORDER_EDIT_BELOW_CREDIT", by: "unit" };
  it("REG-B1595 M2 (T3): a cited line whose one heir is on another axis throws before any hand-over or delete", async () => {
    const d = fakeDb([CASES, M1], { cn: 1, ret: 0 });
    await expect(
      rebuildKeptItems(
        d,
        "inv-1",
        [],
        [
          data({ orderItemId: "O1", qty: 10, subtotal: 100, unitsPerBox: null, unitLabel: null }),
          data({ orderItemId: "O2", qty: 10, subtotal: 100 }),
        ],
      ),
    ).rejects.toMatchObject({ response: expect.objectContaining(refuses) });
    expect(d.creditNoteItem.updateMany).not.toHaveBeenCalled();
    expect(d.returnItem.updateMany).not.toHaveBeenCalled();
    expect(d.invoiceItem.deleteMany).not.toHaveBeenCalled();
  });

  it("REG-B1595 M2: an uncited line may change axis (nothing to misread), and a return alone also cites", async () => {
    const free = fakeDb([CASES, M1], { cn: 0, ret: 0 });
    await expect(
      rebuildKeptItems(
        free,
        "inv-1",
        [],
        [
          data({ orderItemId: "O1", qty: 10, subtotal: 100, unitsPerBox: null, unitLabel: null }),
          data({ orderItemId: "O2", qty: 10, subtotal: 100 }),
        ],
      ),
    ).resolves.toHaveLength(1);
    const ret = fakeDb([CASES, M1], { cn: 0, ret: 1 });
    await expect(
      rebuildKeptItems(
        ret,
        "inv-1",
        [],
        [
          data({ orderItemId: "O1", qty: 10, subtotal: 100, unitsPerBox: null, unitLabel: null }),
          data({ orderItemId: "O2", qty: 10, subtotal: 100 }),
        ],
      ),
    ).rejects.toMatchObject({ response: expect.objectContaining(refuses) });
  });

  it("REG-B1595 M2 (T4): a label-only rename with an equal factor passes, and the citation moves", async () => {
    const d = fakeDb([CASES, M1], { cn: 1, ret: 0 });
    const create = await rebuildKeptItems(
      d,
      "inv-1",
      [],
      [
        data({ orderItemId: "O1", qty: 10, subtotal: 100, unitsPerBox: 12, unitLabel: "cs" }),
        data({ orderItemId: "O2", qty: 10, subtotal: 100 }),
      ],
    );
    expect(d.creditNoteItem.updateMany).toHaveBeenCalledWith({
      where: { invoiceItemId: "L1" },
      data: { invoiceItemId: create[0].id },
    });
  });

  // B1595 MF1 (R-1760 / R-1781): a plain "each" line (no own snapshot) read as cases is another axis, never converted
  it("REG-B1595 MF1: a cited plain each line (no snapshot) edited to a Case x12 unit is refused by unit, nothing written", async () => {
    const d = fakeDb([L1, M1], { cn: 1, ret: 0 });
    const run = rebuildKeptItems(
      d,
      "inv-1",
      [],
      [
        data({ orderItemId: "O1", qty: 3, subtotal: 360, unitsPerBox: 12, unitLabel: "Case" }),
        data({ orderItemId: "O2", qty: 10, subtotal: 100 }),
      ],
    );
    await expect(run).rejects.toMatchObject({
      response: expect.objectContaining({ code: "ORDER_EDIT_BELOW_CREDIT", by: "unit" }),
    });
    expect(d.creditNoteItem.updateMany).not.toHaveBeenCalled();
    expect(d.invoiceItem.deleteMany).not.toHaveBeenCalled();
  });

  it("REG-B1595 MF1: the stored line's axis falls back to its product's pack, as the credit headroom reads it", () => {
    const eachOfPackProduct = row({ product: { unitsPerBox: 12 } }); // no own snapshot: headroom reads 12
    expect(sameAxis(eachOfPackProduct, data({ unitsPerBox: 12 }))).toBe(true);
    expect(sameAxis(eachOfPackProduct, data({ unitsPerBox: 6 }))).toBe(false);
    expect(sameAxis(row(), data({ unitsPerBox: 12 }))).toBe(false); // each to Case x12
    expect(sameAxis(row(), data())).toBe(true); // each to each
    expect(sameAxis(row({ unitsPerBox: 12 }), data({ unitsPerBox: 12, unitLabel: "Case" }))).toBe(
      true,
    ); // a label-only change
  });
});
