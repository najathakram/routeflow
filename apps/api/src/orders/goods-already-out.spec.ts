import { lessGoodsAlreadyOut } from "./goods-already-out";

const line = (qty: number, deliveredQty: number, more: object = {}) => ({
  id: `l${qty}-${deliveredQty}`,
  productId: "p1",
  status: qty ? "DELIVERED" : "CANCELLED",
  qty,
  deliveredQty,
  boxes: 0, // counted in pieces
  pieces: qty,
  ...more,
});
/** A delivered order that booked 144 of p1 out; `lines` as they stand after the edit. */
function db(lines: object[], over: { rows?: object[]; returned?: number; visit?: object[] } = {}) {
  return {
    stockMovement: {
      findMany: jest.fn().mockResolvedValue(over.rows ?? [{ productId: "p1", quantity: -144 }]),
    },
    return: { findMany: jest.fn().mockResolvedValue([]) },
    returnItem: {
      findMany: jest
        .fn()
        .mockResolvedValue(over.returned ? [{ productId: "p1", qty: over.returned }] : []),
    },
    orderItem: { findMany: jest.fn().mockResolvedValue(lines) },
    deliveryMutation: { findMany: jest.fn().mockResolvedValue(over.visit ?? []) },
  };
}
const run = async (
  tx: any,
  delta: number,
  asked: number,
  status = "DELIVERED",
  corrected?: Map<string, number>,
) => {
  const deltas = new Map([["p1", delta]]);
  const order = { id: "o1", status };
  const products = [{ id: "p1", unitsPerBox: 12 }];
  await lessGoodsAlreadyOut(tx, order, deltas, new Map([["p1", asked]]), products, corrected);
  return deltas.get("p1") ?? 0;
};
const OFF = line(0, 144);

describe("lessGoodsAlreadyOut (W-3158)", () => {
  it.each<[string, object[], number, number, number]>([
    ["144 off, 48 back", [OFF, line(48, 0)], 48, 48, 0],
    ["144 off, 200 back: 56 more", [OFF, line(200, 0)], 200, 200, 56],
    [
      "kept at 0 on the bill, 48 back",
      [line(0, 144, { status: "DELIVERED" }), line(48, 0)],
      48,
      48,
      0,
    ],
    ["144 raised to 200: the raise", [line(200, 144)], 56, 200, 56],
    ["48 beside a live 144: the raise", [line(144, 144), line(48, 0)], 48, 192, 48],
    ["100 of 144 delivered, billed 100 then 120: the raise", [line(120, 100)], 20, 120, 20],
    ["100 of 144 delivered, off, 120 back: 20 leave", [line(0, 100), line(120, 0)], 120, 120, 20],
    [
      "12 cases off with no split of their own, 48 pieces back",
      [line(0, 12, { boxes: null, pieces: null }), line(48, 0)],
      48,
      48,
      0,
    ],
    ["no delivered count on record, off, 48 back", [line(0, 0), line(48, 0)], 48, 48, 0],
  ])("%s", async (_name, lines, delta, asked, left) => {
    expect(await run(db(lines), delta, asked)).toBe(left);
  });

  it("refused on the visit (a row, count 0): the raise, for it may still be on the truck", async () => {
    const visit = [{ orderItemId: "l0-0", type: "REFUSED", quantityDelivered: 0 }];
    expect(await run(db([line(0, 0), line(48, 0)], { visit }), 48, 48)).toBe(48);
  });

  it("returned pieces are not out any more: 100 of 144 returned, off, 48 back, 4 leave", async () => {
    expect(await run(db([OFF, line(48, 0)], { returned: 100 }), 48, 48)).toBe(4);
  });

  it("the undo of 'never left' keeps its whole raise, beside an older struck line too", async () => {
    const cut = line(100, 144);
    const undo = new Map([[cut.id, 144]]);
    expect(await run(db([OFF, cut]), 44, 100, "DELIVERED", undo)).toBe(44);
  });

  it("a credit is never changed, and nothing is read for it", async () => {
    const tx = db([line(48, 144)]);
    expect(await run(tx, -96, 48)).toBe(-96);
    expect(tx.stockMovement.findMany).not.toHaveBeenCalled();
  });

  it.each(["CONFIRMED", "OUT_FOR_DELIVERY", "PARTIALLY_DELIVERED", "REFUSED"])(
    "%s: untouched and no read",
    async (status) => {
      const tx = db([OFF, line(48, 0)]);
      expect(await run(tx, 48, 48, status)).toBe(48);
      expect(tx.stockMovement.findMany).not.toHaveBeenCalled();
    },
  );

  it("no SALE rows: the whole raise", async () => {
    expect(await run(db([OFF, line(48, 0)], { rows: [] }), 48, 48)).toBe(48);
  });

  it("a return whose size is unknown: the whole raise", async () => {
    const tx = db([]); // no line is left to size the return by
    tx.return.findMany.mockResolvedValue([{ items: [{ productId: "p1", qty: 1 }] }]);
    expect(await run(tx, 48, 48)).toBe(48);
  });
});
