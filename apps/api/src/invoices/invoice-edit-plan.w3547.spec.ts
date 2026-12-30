/**
 * W-3547 (B1548 + B1547): a boxed product on a line with no box/piece split is levied per piece AND stores its pack, so a
 * later price-only edit keeps the levy. Levy 0.50 a piece, 12 in a box, qty 2: 12.00. Pure functions, no database.
 */
import { editableFreeUnits, linePieceQty } from "@routeflow/pricing";
import { piecesPerQtyOf } from "../credit-notes/line-credit-headroom";
import { clampLineFreeUnits } from "./invoice-edit-figures";
import { buildEditedLines, matchEditLines, type StoredEditRow } from "./invoice-edit-plan";
import { buildManualInvoiceLines } from "./manual-invoice-lines";
import { orderLineShape } from "./order-backsync-lines";

const productMap = new Map([
  ["prod-loose", { id: "prod-loose", unitsPerBox: null, trackedCategoryId: "cat-lv" }],
  ["prod-box", { id: "prod-box", unitsPerBox: 12, trackedCategoryId: "cat-lv" }],
]);
const categoryMap = new Map([
  ["cat-lv", { id: "cat-lv", taxType: "EXCISE_PER_UNIT", rate: "0.5000", priceIncludesTax: false }],
]);

/** A stored, unsplit line of the loose product: 2 x 31.00, levy 1.00. */
const row = (over: Record<string, unknown> = {}): StoredEditRow => ({
  id: "row-1",
  invoiceId: "inv-1",
  productId: "prod-loose",
  description: "acme goods",
  qty: 2,
  unitPrice: 31,
  discount: 0,
  taxRate: 0,
  subtotal: 62,
  boxes: null,
  pieces: null,
  unitsPerBox: null,
  promoFreeUnits: null,
  notes: null,
  orderItemId: null,
  trackedCategoryId: "cat-lv",
  trackedSubcategoryId: null,
  categoryTaxAmount: 1,
  categoryTaxType: "EXCISE_PER_UNIT",
  categoryTaxRate: "0.5000",
  categoryPriceIncludesTax: false,
  ...over,
});

/** The edit payload: row-1 swapped onto the boxed product, no split sent. */
const item = (over: Record<string, unknown> = {}) => ({
  id: "row-1" as string | undefined,
  productId: "prod-box",
  description: "acme goods",
  qty: 2,
  unitPrice: 31,
  discount: 0,
  taxRate: 0,
  ...over,
});

const edit = (items: any[], stored: StoredEditRow[], products = productMap) =>
  buildEditedLines({
    items,
    stored,
    matches: matchEditLines(items, stored),
    productMap: products,
    categoryMap,
    clampFreeUnits: clampLineFreeUnits,
    warn: jest.fn(),
  })[0].data;

const create = (over: Record<string, unknown> = {}) =>
  buildManualInvoiceLines(
    [{ description: "acme goods", productId: "prod-box", qty: 2, unitPrice: 31, ...over }] as never,
    { productMap, categoryMap, tenantId: "t-1", clampFreeUnits: clampLineFreeUnits },
  ).itemsData[0] as Record<string, any>;

/** What the next edit reads back after `data` was written. */
const saved = (data: Record<string, unknown>) => row({ ...data, id: "row-1", invoiceId: "inv-1" });
const repriced = (data: Record<string, unknown>, over: Record<string, unknown> = {}) =>
  edit([item({ productId: data.productId, unitPrice: 32, ...over })], [saved(data)]);

describe("W-3547: an unsplit line of a boxed product is levied and stored in pieces", () => {
  it("swap onto a boxed product with no split: the levy is on 24 pieces", () => {
    expect(edit([item()], [row()])).toMatchObject({
      categoryTaxAmount: 12,
      unitsPerBox: 12,
      boxes: null,
      pieces: null,
      subtotal: 62,
    });
  });

  it("swap, then change only the price: the levy stays 12.00", () => {
    expect(repriced(edit([item()], [row()]))).toMatchObject({
      categoryTaxAmount: 12,
      unitsPerBox: 12,
      boxes: null,
      subtotal: 64,
    });
  });

  it("create unsplit stores the pack, so a price change keeps the levy", () => {
    const created = create();

    expect(repriced(created)).toMatchObject({ categoryTaxAmount: 12, subtotal: 64 });
    expect(created).toMatchObject({ categoryTaxAmount: 12, unitsPerBox: 12, boxes: null });
  });

  it("a line added on an edit stores the pack, so a price change keeps the levy", () => {
    const added = edit([item({ id: undefined })], []);

    expect(repriced(added)).toMatchObject({ categoryTaxAmount: 12, subtotal: 64 });
    expect(added).toMatchObject({ categoryTaxAmount: 12, unitsPerBox: 12, boxes: null });
  });
});

describe("W-3547: what keeps its stored answer", () => {
  it("a kept row stored with no pack is never given today's", () => {
    const old = row({ productId: "prod-box" });

    expect(edit([item({ unitPrice: 32 })], [old])).toMatchObject({
      categoryTaxAmount: 1,
      unitsPerBox: null,
      subtotal: 64,
    });
  });

  it("a kept row with a split is unchanged by a price edit", () => {
    const split = row({
      productId: "prod-box",
      qty: 24,
      boxes: 2,
      pieces: 0,
      unitsPerBox: 12,
      categoryTaxAmount: 12,
    });

    expect(edit([item({ qty: 24, boxes: 2, pieces: 0, unitPrice: 32 })], [split])).toMatchObject({
      categoryTaxAmount: 12,
      unitsPerBox: 12,
      boxes: 2,
      subtotal: 64,
    });
  });

  it("a swap or a new line of a loose product stores no pack", () => {
    const data = edit([item({ productId: "prod-loose" })], [row({ productId: "prod-box" })]);

    expect(data).toMatchObject({ categoryTaxAmount: 1, unitsPerBox: null });
    expect(create({ productId: "prod-loose" })).toMatchObject({ unitsPerBox: null });
  });

  it("a new line's own split keeps its own pack, not today's", () => {
    const split = item({ id: undefined, qty: 12, boxes: 2, pieces: 0 });

    expect(edit([split], [])).toMatchObject({ unitsPerBox: 6, categoryTaxAmount: 6 });
  });

  it("a quoted line keeps its quote's pack, and its quote's 'none recorded'", () => {
    expect(create({ packSnapshot: 6 })).toMatchObject({ unitsPerBox: 6, categoryTaxAmount: 6 });
    expect(create({ packSnapshot: null })).toMatchObject({ unitsPerBox: null });
  });
});

describe("W-3547: a line stored without a split keeps its own size unless another one is sent", () => {
  const boxed = (unitsPerBox: number | null) =>
    new Map([["prod-box", { id: "prod-box", unitsPerBox, trackedCategoryId: "cat-lv" }]]) as never;
  const today24 = boxed(24);
  const at = (unitsPerBox: number | null, over: Record<string, unknown> = {}) =>
    row({ productId: "prod-box", unitsPerBox, categoryTaxAmount: 12, ...over });
  const sent = (over: Record<string, unknown>) => [item({ boxes: 2, pieces: 0, ...over })];

  const noCount = { boxes: undefined, pieces: undefined };

  // The same request on a line stored with no pack at all is what the line answered before W-3547.
  it.each([
    ["a split at today's 24", { qty: 48 }, { boxes: 2, subtotal: 62 }],
    ["a split at a size of its own, 18", { qty: 36 }, { unitsPerBox: 18, categoryTaxAmount: 18 }],
    ["a split and its size", { qty: 48, unitsPerBox: 24 }, { boxes: 2, subtotal: 62 }],
    ["a new size alone", { qty: 3, ...noCount, unitsPerBox: 24 }, { boxes: null, subtotal: 93 }],
    [
      "a new size alone and a price",
      { qty: 2, ...noCount, unitsPerBox: 24, unitPrice: 32 },
      { subtotal: 64, categoryTaxAmount: 24 },
    ],
    ["under one box and the size", { qty: 6, boxes: 0, pieces: 6, unitsPerBox: 24 }, { pieces: 6 }],
  ])("%s is saved as before, money included", (_what, over, want) => {
    const saved24 = edit(sent(over), [at(12)], today24);

    expect(saved24).toMatchObject({ unitsPerBox: 24, ...want });
    expect(saved24).toEqual(edit(sent(over), [at(null)], today24));
  });

  it("a split at the line's own 12 stays at 12, also under one box and with no pack on the product", () => {
    const own = { unitsPerBox: 12, boxes: 2, subtotal: 62, categoryTaxAmount: 12 };

    expect(edit(sent({ qty: 24 }), [at(12)], today24)).toMatchObject(own);
    expect(edit(sent({ qty: 24 }), [at(12)], boxed(null))).toMatchObject(own);
    expect(edit(sent({ qty: 6, boxes: 0, pieces: 6 }), [at(12)], today24)).toMatchObject({
      unitsPerBox: 12,
      subtotal: 15.5,
      categoryTaxAmount: 3,
    });
  });

  it.each([
    ["2 with 2 boxes", { qty: 2 }, { qty: 24, subtotal: 62, categoryTaxAmount: 12 }],
    ["25 with 2 boxes", { qty: 25 }, { qty: 24, subtotal: 62, categoryTaxAmount: 12 }],
    ["24 with 2 boxes + 1", { qty: 24, pieces: 1 }, { qty: 25, categoryTaxAmount: 12.5 }],
    ["15 with 0 boxes + 5", { qty: 15, boxes: 0, pieces: 5 }, { qty: 5, categoryTaxAmount: 2.5 }],
    [
      "15 with 5 pieces alone",
      { qty: 15, boxes: undefined, pieces: 5 },
      { qty: 5, boxes: 0, pieces: 5, categoryTaxAmount: 2.5 },
    ],
    [
      "1 with 5 pieces alone",
      { qty: 1, boxes: undefined, pieces: 5 },
      { qty: 5, boxes: 0, pieces: 5, categoryTaxAmount: 2.5 },
    ],
    [
      "5 with 5 pieces alone",
      { qty: 5, boxes: undefined, pieces: 5 },
      { qty: 5, boxes: 0, pieces: 5, categoryTaxAmount: 2.5 },
    ],
  ])(
    "%s: the boxes and pieces decide the count, and a line with no size refuses it",
    (_what, over, want) => {
      expect(edit(sent(over), [at(12)], today24)).toMatchObject({ unitsPerBox: 12, ...want });
      expect(() => edit(sent(over), [at(null)], today24)).toThrow("set the box and piece");
    },
  );

  it("a size that contradicts the sent count is refused", () => {
    for (const over of [
      { qty: 24, unitsPerBox: 24 },
      { qty: 25, unitsPerBox: 24 },
      { qty: 48, unitsPerBox: 12 },
    ])
      expect(() => edit(sent(over), [at(12)], today24)).toThrow(/disagrees|is not 2 boxes/);
  });

  it("a line stored WITH a split keeps its own size over today's", () => {
    const split = at(12, { qty: 24, boxes: 2, pieces: 0 });

    expect(() => edit(sent({ qty: 48 }), [split], today24)).toThrow("this line's pack is 12");
    expect(edit(sent({ qty: 24, unitPrice: 32 }), [split], today24)).toMatchObject({
      unitsPerBox: 12,
      categoryTaxAmount: 12,
      subtotal: 64,
    });
  });

  it("a price change alone keeps the line's 12, not today's 24", () => {
    expect(edit([item({ unitPrice: 32 })], [at(12)], today24)).toMatchObject({
      unitsPerBox: 12,
      boxes: null,
      categoryTaxAmount: 12,
      subtotal: 64,
    });
  });
});

describe("W-3547: a pack beside empty boxes moves no amount and no free units", () => {
  const free = { qty: 3, promoFreeUnits: 1 };
  // 3 boxes, 1 free: 2 x 31.00. The levy is on all 36 pieces.
  const charged = { subtotal: 62, promoFreeUnits: 1, categoryTaxAmount: 18, unitsPerBox: 12 };

  it("create, swap and add price the boxes as before", () => {
    expect(create(free)).toMatchObject(charged);
    expect(edit([item(free)], [row()])).toMatchObject(charged);
    expect(edit([item({ ...free, id: undefined })], [])).toMatchObject(charged);
  });

  it("a later price edit prices the boxes as before", () => {
    expect(repriced(create(free), free)).toMatchObject({
      subtotal: 64,
      promoFreeUnits: 1,
      categoryTaxAmount: 18,
    });
  });

  it("the line sent back unchanged is untouched, with the same editable free units", () => {
    const stored = saved(create(free));

    expect(matchEditLines([item(free)], [stored])[0].untouched).toBe(true);
    expect(editableFreeUnits(stored as never)).toBe(1);
    expect(editableFreeUnits({ ...stored, unitsPerBox: null } as never)).toBe(1);
  });

  it("piece readers count at the sale's pack, and the order line stays loose", () => {
    const stored = saved(create());

    expect(piecesPerQtyOf(stored as never)).toBe(12);
    expect(linePieceQty(stored as never, 24)).toBe(24); // a repack to 24 moves nothing
    const orderLine = { id: "ol-1", productId: "prod-box", boxes: null, unitsPerBox: null };
    expect(orderLineShape(orderLine, { qty: 2, sample: stored, n: 1 })).toMatchObject({
      qty: 2,
      boxes: null,
      pieces: null,
      unitsPerBox: 12,
    });
  });
});
