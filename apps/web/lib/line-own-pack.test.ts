import { lineDisplayPack, lineOwnPack, soldSizeNote } from "./line-own-pack";

const base = {
  productId: "p1",
  unitPrice: 10,
  unitsPerBox: null,
  unitLabel: null,
  promoFreeUnits: 0,
  product: { unitsPerBox: 24 },
};

describe("lineOwnPack (SA-1097 A-6: the split evidence is boxes OR pieces)", () => {
  it("{boxes null, pieces 6} priced at the live 24-pack (2.50) reads the live pack", () => {
    const li = { ...base, qty: 6, boxes: null, pieces: 6, subtotal: 2.5 };
    expect(lineOwnPack(li)).toEqual({ kind: "pack", pack: 24 });
    expect(lineDisplayPack(li)).toBe(24);
  });

  it("{boxes null, pieces 6} priced as plain units (60.00) was sold with no pack", () => {
    const li = { ...base, qty: 6, boxes: null, pieces: 6, subtotal: 60 };
    expect(lineOwnPack(li)).toEqual({ kind: "none" });
    expect(lineDisplayPack(li)).toBeNull();
  });

  it("{boxes null, pieces 6} whose money fits neither pack is unreadable", () => {
    expect(lineOwnPack({ ...base, qty: 6, boxes: null, pieces: 6, subtotal: 7 })).toEqual({
      kind: "unreadable",
    });
  });

  it("a zero-priced {boxes 0, pieces 6} line reads the live pack (nothing to misread)", () => {
    expect(
      lineOwnPack({ ...base, unitPrice: 0, qty: 6, boxes: 0, pieces: 6, subtotal: 0 }),
    ).toEqual({ kind: "pack", pack: 24 });
  });

  it("guards: no split at all, a snapshot, a unit label or no product stay as-stored", () => {
    expect(lineOwnPack({ ...base, qty: 6, boxes: null, pieces: null, subtotal: 2.5 })).toEqual({
      kind: "as-stored",
    });
    expect(
      lineOwnPack({ ...base, unitsPerBox: 12, qty: 12, boxes: 1, pieces: 0, subtotal: 10 }),
    ).toEqual({ kind: "as-stored" });
    expect(
      lineOwnPack({ ...base, unitLabel: "case", qty: 6, boxes: null, pieces: 6, subtotal: 2.5 }),
    ).toEqual({ kind: "as-stored" });
    expect(
      lineOwnPack({ ...base, productId: null, qty: 6, boxes: null, pieces: 6, subtotal: 2.5 }),
    ).toEqual({ kind: "as-stored" });
  });
});

describe("a plain line and the size it was sold in (W-3407)", () => {
  const plain = (packAtSale: number | null | undefined, today: number | null) => ({
    ...base,
    qty: 10,
    boxes: null,
    pieces: null,
    subtotal: 100,
    packAtSale,
    product: { unitsPerBox: today },
  });
  const unknown = "Size when sold isn't on record. Counted in today's box of 12.";

  it.each([
    // sold in, today, the size shown, the sentence before and after the count is changed
    [24, 12, 24, "Sold in boxes of 24. Today's box is 12.", "same"],
    [24, 48, 24, "Sold in boxes of 24. Today's box is 48.", "same"],
    [24, null, null, "Sold in boxes of 24. The product has no box size today.", "same"],
    [24, 1, null, "Sold in boxes of 24. The product has no box size today.", "same"],
    [24, 24, 24, null, null],
    [1, 10, null, "Sold without a box size. Today's box is 10.", "same"],
    [1, null, null, null, null],
    [1, 1, null, null, null],
    [null, 12, 12, null, unknown],
    [undefined, 12, 12, null, unknown],
    [null, null, null, null, null],
  ])("sold in %s, today %s: size %s", (sold, today, pack, before, after) => {
    const li = plain(sold, today);
    expect(lineDisplayPack(li)).toBe(pack);
    expect(soldSizeNote(li, false)).toBe(before);
    expect(soldSizeNote(li, true)).toBe(after === "same" ? before : after);
  });

  it.each([
    ["its own size", { unitsPerBox: 12 }],
    ["a split", { boxes: 10, pieces: 0 }],
    ["a named unit", { unitLabel: "Case" }],
    ["no product", { productId: null }],
  ])("a line with %s says nothing", (_what, own) => {
    expect(soldSizeNote({ ...plain(24, 12), ...own }, true)).toBeNull();
  });
});
