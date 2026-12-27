import type { PackReadings } from "@routeflow/types";
import { carryCount, inPieces, suggest, type SourceRow } from "./pack-intro-sources";

/** W-2213: the count after a first box size, from the rows that made it. N = 5, price 55.00 a box unless a row says so. */
const N = 5;
const PRICE = 55;
let id = 0;
const row = (type: string, quantity: number, over: Partial<SourceRow> = {}): SourceRow => ({
  id: `m${(id += 1)}`,
  type,
  quantity,
  unitCost: null,
  reference: null,
  stockAfter: null,
  ...over,
});
const bill = (qty: number, unitCost: number, stated = false) =>
  row("PURCHASE", qty, { unitCost, stated });
const sale = (qty: number, own = 0) => row("SALE", -qty, { own: -own });
/** A posted count of `counted`, taken when the stock showed `expected`. */
const count = (counted: number, expected: number) =>
  row("ADJUSTMENT", counted - expected, { counted });

const sources = (rows: SourceRow[], boxPrice = PRICE) => {
  let stock = 0;
  for (const r of rows) r.stockAfter = stock += r.quantity;
  return { rows, stock, n: N, boxPrice, foldable: true };
};
const read = (received: PackReadings["received"], sold: "box" | "piece", hand = sold) => ({
  received,
  sold,
  hand,
});
const at = (each: number) => ({ min: each, max: each });
const figures = (o: ReturnType<typeof inPieces>) => [o.stock, o.average];

describe("the count after a first box size (W-2213)", () => {
  it("S-1: pieces in, boxes out: piece / box is filled in and gives 60 at 10.0000", () => {
    const src = sources([bill(100, 10), sale(8)]);
    expect(suggest(src, { sale: at(55) })).toMatchObject({ received: "piece", sold: "box" });
    const out = inPieces(src, read("piece", "box", "piece"));
    expect(figures(out)).toEqual([60, 10]);
    expect(out.boxRows).toEqual([]);
  });

  it("S-2: two bills, two units: each / box, 160 at 10.0000, and only the box bill is recorded", () => {
    const src = sources([bill(100, 10), bill(20, 50), sale(8)]);
    expect(suggest(src, { sale: at(55) })).toMatchObject({ received: "each", sold: "box" });
    const out = inPieces(src, read("each", "box", "piece"));
    expect(figures(out)).toEqual([160, 10]);
    expect(out.boxRows).toEqual([src.rows[1].id]);
  });

  it("S-3: a stated line is never multiplied", () => {
    const both = sources([bill(20, 10, true), bill(20, 50), sale(8)]);
    expect(figures(inPieces(both, read("box", "box")))).toEqual([80, 10]);
    const caseOf12 = sources([bill(120, 10, true), sale(8)]);
    expect(suggest(caseOf12, { sale: at(55) }).sold).toBe("box");
    expect(figures(inPieces(caseOf12, read("box", "box")))).toEqual([80, 10]);
  });

  it("S-4: a count resets the sum, in the unit it was counted in", () => {
    const pieces = sources([bill(100, 10), sale(8), count(60, 92), sale(2)]);
    expect(suggest(pieces, { sale: at(55) }).hand).toBe("piece");
    expect(figures(inPieces(pieces, read("piece", "box", "piece")))).toEqual([50, 10]);

    const boxes = sources([bill(100, 10), sale(8), count(12, 92), sale(2)]);
    expect(suggest(boxes, { sale: at(55) }).hand).toBe("box");
    const out = inPieces(boxes, read("piece", "box", "box"));
    expect(figures(out)).toEqual([50, 10]);
    expect(out.boxRows).toEqual(["hand"]);
  });

  it("S-5: a price that may be per piece fills in nothing", () => {
    const none = { received: null, sold: null, hand: null, cost: null };
    expect(suggest(sources([bill(100, 10), sale(8)], 11), { sale: at(11) })).toEqual(none);
    const case2 = sources([bill(20, 50), sale(8)]);
    expect(suggest(case2, { sale: at(55) })).toEqual(none);
    expect(suggest(case2, { sale: at(55), priceTyped: true })).toMatchObject({
      received: "box",
      sold: "box",
    });
  });

  it("S-6: the same answer everywhere equals today's two answers", () => {
    const src = sources([bill(100, 10), sale(8)]);
    expect(figures(inPieces(src, read("box", "box")))).toEqual([460, 2]);
    expect(figures(inPieces(src, read("piece", "piece")))).toEqual([92, 10]);
  });

  it("S-7: goods sold between counting and posting stay on top of the counted number", () => {
    // 60 counted at 92, two boxes out, then posted: 90 becomes 58
    const src = sources([bill(100, 10), sale(8), sale(2), count(60, 92)]);
    expect(src.stock).toBe(58);
    expect(figures(inPieces(src, read("piece", "box", "piece")))).toEqual([50, 10]);
  });

  it("S-8: an open count is carried into the new pieces", () => {
    const src = sources([bill(20, 50), sale(8)]);
    const carry = (r: ReturnType<typeof read>, counted: number) =>
      carryCount(src, r, { counted, expected: 12 });
    expect(carry(read("box", "piece", "piece"), 90)).toEqual({ counted: 90, expected: 92 });
    expect(carry(read("box", "piece", "box"), 18)).toEqual({ counted: 90, expected: 92 });
    expect(carry(read("box", "box"), 11)).toEqual({ counted: 55, expected: 60 });
    expect(carry(read("piece", "piece"), 11)).toEqual({ counted: 11, expected: 12 });
  });

  it("S-8b: goods sold after an open count was taken keep their own unit", () => {
    const src = sources([bill(20, 50), sale(8), sale(3)]);
    // counted 90 pieces when the stock showed 12, then 3 singles left: posts to 87
    const line = carryCount(src, read("box", "piece"), { counted: 90, expected: 12 });
    expect(inPieces(src, read("box", "piece")).stock + line.counted - line.expected).toBe(87);
  });

  it("S-9: pieces of an open line in its own unit are never multiplied", () => {
    const src = sources([bill(100, 10), sale(8), sale(12, 12)]);
    expect(inPieces(src, read("piece", "box")).stock).toBe(48);
  });

  it("stock no row explains: more than the rows is by hand, less went out", () => {
    const src = sources([bill(20, 10, true)]);
    expect(inPieces({ ...src, stock: 23 }, read("piece", "piece", "box")).stock).toBe(35);
    expect(inPieces({ ...src, stock: 17 }, read("piece", "box", "piece")).stock).toBe(5);
  });
});
