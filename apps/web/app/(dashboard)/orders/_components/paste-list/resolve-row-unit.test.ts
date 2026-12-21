import type { ProductUnitLevel } from "@routeflow/types";
import { resolveRowUnit, type RowUnitInput } from "./resolve-row-unit";

/**
 * W-2475 (money, units): ONE pure rule gives both the preview text and the exact addLine arguments of a pasted row.
 * A pasted code is a typed code (SA-580): the code's own level decides, and only a SHARED code reads the default unit.
 */
const lvl = (over: Partial<ProductUnitLevel>) =>
  ({
    id: over.label,
    price: null,
    priceTier2: null,
    priceTier3: null,
    priceTier4: null,
    priceTier5: null,
    isDefaultSelling: false,
    sortOrder: 0,
    ...over,
  }) as ProductUnitLevel;

const base = {
  id: "p1",
  name: "Acme Chips",
  sku: "ACME-100",
  unitSku: "ACME-100U",
  barcode: null,
  barcodes: [],
  unit: "case",
  unitsPerBox: 12,
  pricePerUnit: "30.00",
  isActive: true,
};
// a legacy `barcode` on a boxed product resolves at BOTH levels: a shared code
const shared = { ...base, barcode: "0123456789012" };

const input = (over: Partial<RowUnitInput> = {}): RowUnitInput => ({
  code: "ACME-100",
  product: base,
  qty: 3,
  tier: 1,
  isStaff: true,
  unitsEnabled: true,
  unitsKnown: true,
  ...over,
});
const CARTON = lvl({ label: "Carton", factorToBase: 24, price: "50.00", isDefaultSelling: true });
const PIECE_DEFAULT = lvl({ label: "Piece", factorToBase: 1, isDefaultSelling: true });
const ready = (r: ReturnType<typeof resolveRowUnit>) => {
  if (r.kind !== "ready") throw new Error(`expected ready, got ${r.kind}`);
  return r;
};

describe("resolveRowUnit", () => {
  it("plain SKU, 12 per pack, 3 gives {qty:36, boxes:3, pieces:0}", () => {
    const r = ready(resolveRowUnit(input()));
    expect(r.ordered).toEqual({ qty: { qty: 36, boxes: 3, pieces: 0 } });
    expect(r.text).toBe("3 boxes");
  });

  it("unit code, 12 per pack, 15 gives {qty:15, boxes:1, pieces:3}", () => {
    const r = ready(resolveRowUnit(input({ code: "ACME-100U", qty: 15 })));
    expect(r.ordered).toEqual({ qty: { qty: 15, boxes: 1, pieces: 3 } });
    expect(r.text).toBe("1 box + 3 pcs");
  });

  it("shared code with units off, or not staff, is the pack and reads no ladder; units unknown waits; a failed ladder is not addable", () => {
    const code = "0123456789012";
    const pack = { qty: { qty: 36, boxes: 3, pieces: 0 } };
    expect(
      ready(resolveRowUnit(input({ code, product: shared, unitsEnabled: false }))).ordered,
    ).toEqual(pack);
    expect(ready(resolveRowUnit(input({ code, product: shared, isStaff: false }))).ordered).toEqual(
      pack,
    );
    expect(resolveRowUnit(input({ code, product: shared, unitsKnown: false }))).toEqual({
      kind: "wait",
    });
    expect(resolveRowUnit(input({ code, product: shared }))).toEqual({ kind: "wait" });
    expect(resolveRowUnit(input({ code, product: shared, units: "failed" }))).toEqual({
      kind: "failed",
    });
    // a plain SKU never waits for the ladder, loaded or not
    expect(resolveRowUnit(input({ unitsKnown: false })).kind).toBe("ready");
  });

  it("shared code, Carton default, 3 gives {qty:{qty:3}, unit: Carton}", () => {
    const r = ready(
      resolveRowUnit(input({ code: "0123456789012", product: shared, units: [CARTON] })),
    );
    expect(r.ordered.qty).toEqual({ qty: 3 });
    expect(r.ordered.unit).toEqual(expect.objectContaining({ value: "Carton", kind: "level" }));
    expect(r.text).toBe("3 Cartons");
  });

  it("shared code, derived Piece default, 3 gives {qty:3, boxes:0, pieces:3} and no unit", () => {
    const r = ready(
      resolveRowUnit(input({ code: "0123456789012", product: shared, units: [PIECE_DEFAULT] })),
    );
    expect(r.ordered).toEqual({ qty: { qty: 3, boxes: 0, pieces: 3 } });
    expect(r.ordered.unit).toBeUndefined();
    expect(r.text).toBe("3 pcs");
  });

  it("plain SKU on a Piece-default product is ready at 3 packs with usual 'Piece', never held", () => {
    const r = ready(resolveRowUnit(input({ units: [PIECE_DEFAULT] })));
    expect(r.ordered).toEqual({ qty: { qty: 36, boxes: 3, pieces: 0 } });
    expect(r.usual).toBe("Piece");
    expect(ready(resolveRowUnit(input())).usual).toBeUndefined();
  });

  it("no pack gives {qty:3}; a pack of one gives {qty:3, boxes:3, pieces:0}", () => {
    const loose = { ...base, unitsPerBox: null };
    expect(ready(resolveRowUnit(input({ product: loose }))).ordered).toEqual({ qty: { qty: 3 } });
    const one = { ...base, unitsPerBox: 1 };
    expect(ready(resolveRowUnit(input({ product: one }))).ordered).toEqual({
      qty: { qty: 3, boxes: 3, pieces: 0 },
    });
    expect(ready(resolveRowUnit(input({ code: "ACME-100U", product: one }))).ordered).toEqual({
      qty: { qty: 3, boxes: 3, pieces: 0 },
    });
  });
});
