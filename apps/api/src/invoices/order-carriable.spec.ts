import { readFileSync } from "fs";
import { join } from "path";
import { BadRequestException } from "@nestjs/common";
import { toOrderEdit } from "./correction/invoice-line-to-order-edit";
import { sentPieces, uncarriedFigures } from "./order-carriable";

/**
 * IF-1S.R PR 1 (G1): the list of figures an order line cannot carry (line discount, tax rate, free units, unit, wording)
 * lives once, in `invoices/order-carriable.ts` (`uncarriedFigures`). The sale-edit translator refuses them in the same words,
 * but for a stored line's discount, which it takes since W-3164.
 */
const stored = [
  {
    id: "r1",
    orderItemId: "l1",
    productId: "pA",
    qty: 10,
    unitPrice: 5,
    discount: 0,
    taxRate: 0.0825,
    promoFreeUnits: 0,
    unitLabel: null,
    description: "Acme crate",
  },
];
const lines = [{ id: "l1", productId: "pA", qty: 10, deliveredQty: 0 }];
const same = { id: "r1", productId: "pA", qty: 10, unitPrice: 5, description: "Acme crate" };
const refusal = (name: string, where = "from the invoice") =>
  `On this sale this line's ${name} can't change ${where}. Change the quantity or the price.`;
const save = (item: Record<string, unknown>) =>
  toOrderEdit(stored, lines, [{ ...same, ...item }] as never, new Map());

describe("the sale-edit translator refuses the same fields after the move, but for a discount", () => {
  it.each([
    ["tax rate", { taxRate: 0.1 }],
    ["free units", { promoFreeUnits: 1 }],
    ["unit", { unitLabel: "each" }],
    ["description", { description: "Acme crate (blue)" }],
  ])("a changed %s is refused, naming it", (name, change) => {
    expect(() => save(change)).toThrow(BadRequestException);
    expect(() => save(change)).toThrow(refusal(name));
  });

  it("several changed figures are named together, in the list's order", () => {
    expect(() =>
      save({
        discount: 2,
        taxRate: 0.1,
        promoFreeUnits: 1,
        unitLabel: "each",
        description: "Acme crate (blue)",
      }),
    ).toThrow(refusal("tax rate, free units, unit, description"));
  });

  it("W-3164: a changed discount alone is carried", () => {
    expect(() => save({ discount: 2 })).not.toThrow();
  });

  it("a figure sent unchanged (or not sent) is carried: no refusal", () => {
    expect(() =>
      save({
        discount: 0,
        taxRate: 0.0825,
        promoFreeUnits: 0,
        unitLabel: " ",
        description: " Acme crate ",
      }),
    ).not.toThrow();
    expect(() => save({})).not.toThrow();
  });

  it("a line added to the sale is refused for a discount it cannot carry", () => {
    expect(() =>
      toOrderEdit(stored, lines, [{ ...same, id: undefined, discount: 1 }] as never, new Map()),
    ).toThrow(refusal("discount", "in this save"));
  });
});

describe("uncarriedFigures: the one list, asked directly", () => {
  const ref = {
    discount: 0,
    taxRate: 0.0825,
    promoFreeUnits: 0,
    unitLabel: null,
    description: "Acme crate",
  };
  it("names, in order, every figure that differs from the reference; a key left off is not asked", () => {
    expect(uncarriedFigures({}, ref)).toEqual([]);
    expect(uncarriedFigures({ discount: 1, taxRate: 0.1, description: "x" }, ref)).toEqual([
      "discount",
      "tax rate",
      "description",
    ]);
    expect(uncarriedFigures({ promoFreeUnits: 2, unitLabel: "each" }, ref)).toEqual([
      "free units",
      "unit",
    ]);
  });
  it("money is compared in cents; text is trimmed", () => {
    expect(uncarriedFigures({ discount: 0.001, description: " Acme crate " }, ref)).toEqual([]);
    expect(uncarriedFigures({ discount: 0.01 }, ref)).toEqual(["discount"]);
  });
  it("with no reference (a line not on the sale yet) a tax rate and a description have nothing to differ from", () => {
    expect(uncarriedFigures({ taxRate: 0.5, description: "x" }, null)).toEqual([]);
    expect(uncarriedFigures({ discount: 1, promoFreeUnits: 1, unitLabel: "each" }, null)).toEqual([
      "discount",
      "free units",
      "unit",
    ]);
  });
});

const unchanged: { row: object; rows: { name: string; pieces: number }[] } = JSON.parse(
  readFileSync(join(__dirname, "unchanged-line.table.json"), "utf8"),
);

describe("sentPieces (W-2580, W-2801): what a line counts, in pieces", () => {
  const part = { unitLabel: "Case", boxes: 3, pieces: 8, unitsPerBox: 12, qty: "44" };
  const whole = { ...part, pieces: 0, qty: "36" };
  const off = { ...part, qty: "40", unitPrice: "24" };
  it.each([
    ["an unchanged count keeps the 8 loose pieces", 3, "Case", part, 44], // before: 36, asked about as a cut
    ["a changed count is whole Cases", 4, "Case", part, 48],
    ["a smaller count is whole Cases", 2, "Case", part, 24],
    ["no loose pieces: 3 Cases", 3, "Case", whole, 36],
    ["another unit is counted, never kept", 3, "Pack", part, 36],
    ["W-3832: a split that disagrees, unchanged: the row's own 40", 3, "Case", off, 40],
    ["W-3832: a split that disagrees, now 4 Cases", 4, "Case", off, 48],
    ["no unit named: already pieces", 40, undefined, part, 40],
    ["a line not on the invoice yet", 3, "Case", undefined, 3],
  ])("%s", (_what, qty, unitLabel, row, pieces) => {
    expect(sentPieces({ qty, unitLabel }, row)).toBe(pieces);
  });
  it("W-3832: at a new price that line is counted again, as the order counts it", () => {
    const pieces = (unitPrice: number) => sentPieces({ qty: 3, unitLabel: "Case", unitPrice }, off);
    expect([pieces(24), pieces(25)]).toEqual([40, 36]);
  });
  // the invoice form shows its amounts by the same table (page.unchanged-line.test.tsx)
  it.each(unchanged.rows.map((r) => [r.name, r] as const))("W-3832, as the form: %s", (_n, r) =>
    expect(sentPieces({ ...r, unitLabel: "Case" }, unchanged.row)).toBe(r.pieces),
  );
});
