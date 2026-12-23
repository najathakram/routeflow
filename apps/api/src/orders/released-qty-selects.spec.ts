import { PACK_LINE_SELECT, shippedQtyOf } from "../returns/returns-pieces.util";
import { doorLinesOf, HELD_LINE_SELECT } from "./order-edit-restrictions";
import { bookedPieces, STOCK_SALE_LINE_SELECT, STOCK_SETTLE_SELECT } from "./order-stock";

/**
 * W-2853: what an order holds out of stock is `max(qty - releasedQty, deliveredQty)`. A read that feeds it and leaves the
 * column out would book the released goods twice without any error, so every select that feeds it is pinned here.
 */
describe("W-2853: every read behind the booked figure carries releasedQty", () => {
  it.each([
    ["STOCK_SALE_LINE_SELECT", STOCK_SALE_LINE_SELECT],
    ["STOCK_SETTLE_SELECT", STOCK_SETTLE_SELECT],
    ["HELD_LINE_SELECT", HELD_LINE_SELECT],
    ["doorLinesOf", doorLinesOf("o").select],
    ["PACK_LINE_SELECT", PACK_LINE_SELECT],
  ])("%s", (_name, select) => {
    expect(select).toMatchObject({ deliveredQty: true, releasedQty: true });
  });

  it.each([
    // [qty, delivered, released, booked]
    [10, 6, null, 10], // an order from before the column: every figure as it was
    [10, 6, 4, 6],
    [10, 0, 10, 0],
    [12, 6, 4, 8],
    [6, 6, null, 6],
    [4, 6, null, 6],
  ])(
    "qty %s, delivered %s, released %s: %s left the shelf",
    (qty, deliveredQty, releasedQty, n) => {
      expect(shippedQtyOf({ qty, deliveredQty, releasedQty })).toBe(n);
      const line = { id: "l", productId: "p", qty, deliveredQty, releasedQty, status: "CONFIRMED" };
      const booked = bookedPieces([line], [line]).matched;
      expect(booked).toEqual({ before: n, after: n });
    },
  );
});
