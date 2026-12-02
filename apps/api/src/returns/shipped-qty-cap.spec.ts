import type { DeliveredBasis } from "../invoices/delivered-basis-by-line";
import { lineNeverBilled } from "./never-billed-split";
import { shippedQtyOf, soldQtyForProduct } from "./returns-pieces.util";

/**
 * IF-1S PR 2 amendment (lead 12-01): the return cap and the never-billed gap read what LEFT on a line, `max(qty,
 * deliveredQty)`, never only the billed qty. On a line whose qty is at least its delivered figure both are master's.
 */
const basis = (rows: Record<string, number>): DeliveredBasis => ({
  hasMutations: Object.keys(rows).length > 0,
  byLineId: new Map(Object.entries(rows)),
});

describe("IF-1S PR 2 amendment: the return cap and the never-billed gap read deliveredQty", () => {
  it("shippedQtyOf is max(qty, deliveredQty); qty alone when nothing was delivered", () => {
    expect(shippedQtyOf({ qty: 0, deliveredQty: 10 })).toBe(10);
    expect(shippedQtyOf({ qty: 12, deliveredQty: 10 })).toBe(12);
    expect(shippedQtyOf({ qty: 6 })).toBe(6);
  });

  it("the pooled cap counts a shipped line billed down to 0 (wrong value: 0, the return refused)", () => {
    const order = {
      lineItems: [
        { productId: "A", qty: 0, deliveredQty: 10, status: "DELIVERED" },
        { productId: "A", qty: 3, deliveredQty: 3, status: "CANCELLED" },
      ],
    };
    expect(soldQtyForProduct(order, "A")).toBe(10);
  });

  it("billed down 10 to 0: all 10 delivered pieces are never billed (wrong value: 0, so refunded)", () => {
    expect(lineNeverBilled({ id: "L", qty: 0, deliveredQty: 10 }, basis({ L: 10 }), 0)).toBe(10);
  });

  it("mirror, billed 10 of 10: nothing never billed", () => {
    expect(lineNeverBilled({ id: "L", qty: 10, deliveredQty: 10 }, basis({ L: 10 }), 10)).toBe(0);
  });

  it("master's short delivery is unchanged: ordered 12, delivered 10, invoiced 10 -> 2 never billed", () => {
    expect(lineNeverBilled({ id: "L", qty: 12, deliveredQty: 10 }, basis({ L: 10 }), 10)).toBe(2);
  });
});
