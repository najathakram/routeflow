/**
 * B1458 (W-1447 PR-A): the pure never-billed split. The DB proof is b1458-never-billed-return.db.spec.ts; this file pins the
 * arithmetic the receive freeze and every money reader share.
 */
import {
  billedPart,
  freezeNeverBilled,
  takesNeverBilledFirst,
  lineNeverBilled,
  neverBilledOf,
  neverDeliveredMessage,
  splitReturnItems,
  unbilledFirst,
} from "./never-billed-split";
import { unitWords } from "@routeflow/pricing";
import { neverBilledQtyFromBasis, type DeliveredBasis } from "../invoices/delivered-basis-by-line";

const basis = (rows: Record<string, number>): DeliveredBasis => ({
  hasMutations: Object.keys(rows).length > 0,
  byLineId: new Map(Object.entries(rows)),
});

describe("B1458 neverBilledQtyFromBasis", () => {
  it("an order with no evidence rows bills every line in full: never-billed 0", () => {
    expect(neverBilledQtyFromBasis({ id: "L", qty: 12 }, basis({}))).toBe(0);
  });
  it("a line with no evidence row of its own (evidence elsewhere) bills in full: 0", () => {
    expect(neverBilledQtyFromBasis({ id: "L", qty: 12 }, basis({ OTHER: 3 }))).toBe(0);
  });
  it("a line delivered 10 of 12: never-billed 2", () => {
    expect(neverBilledQtyFromBasis({ id: "L", qty: 12 }, basis({ L: 10 }))).toBe(2);
  });
  it("a row above qty clamps: never-billed 0, never negative", () => {
    expect(neverBilledQtyFromBasis({ id: "L", qty: 12 }, basis({ L: 14 }))).toBe(0);
  });
});

describe("B1458 the origin rule (SA-1328, widened to INLINE by F8)", () => {
  it.each([
    [{ kind: "STANDARD", capturedRole: "DRIVER" }, true],
    [{ kind: "STANDARD", capturedRole: "OPERATOR" }, false],
    [{ kind: "STANDARD", capturedRole: "TENANT_ADMIN" }, false],
    [{ kind: "STANDARD", capturedRole: "CUSTOMER" }, false],
    [{ kind: "STANDARD", capturedRole: null }, false],
    // F8: the role decides, not the door: a driver's inline return takes never-billed pieces first too
    [{ kind: "INLINE", capturedRole: "DRIVER" }, true],
    [{ kind: "INLINE", capturedRole: "OPERATOR" }, false],
    [{ kind: "INLINE", capturedRole: null }, false],
  ])("%j -> truck %s", (ret, truck) => {
    expect(takesNeverBilledFirst(ret)).toBe(truck);
  });
});

describe("B1458 billedPart / splitReturnItems", () => {
  it("a null split is all billed (master)", () => {
    const it = { productId: "P", qty: 2, neverBilledQty: null };
    expect(neverBilledOf(it)).toBe(0);
    expect(billedPart(it)).toBe(it);
    expect(splitReturnItems([it])).toEqual({ billed: [it], neverBilled: [] });
  });
  it("a wholly never-billed item has no billed part", () => {
    const s = splitReturnItems([{ productId: "P", qty: 2, neverBilledQty: 2 }]);
    expect(s.billed).toEqual([]);
    expect(s.neverBilled).toEqual([{ productId: "P", qty: 2, neverBilledQty: 2 }]);
  });
  it("a mixed item: 3 returned, 2 never billed -> billed 1, never billed 2", () => {
    const s = splitReturnItems([{ productId: "P", qty: 3, neverBilledQty: "2" }]);
    expect(s.billed).toEqual([{ productId: "P", qty: 1, neverBilledQty: null }]);
    expect(s.neverBilled.map((i) => i.qty)).toEqual([2]);
  });
  it("billedPart twice is billedPart once", () => {
    const once = billedPart({ productId: "P", qty: 3, neverBilledQty: 2 });
    expect(billedPart(once)).toEqual(once);
  });
  it("a split above qty never makes a negative billed part", () => {
    expect(billedPart({ productId: "P", qty: 2, neverBilledQty: 5 }).qty).toBe(0);
  });
});

describe("B1458 freezeNeverBilled", () => {
  const line = { id: "L", productId: "P", qty: 12, status: "DELIVERED" };
  it("a truck return of 2 on 10/12 freezes 2", () => {
    const out = freezeNeverBilled(
      [{ id: "i1", productId: "P", qty: 2 }],
      [line],
      basis({ L: 10 }),
      [],
    );
    expect(out.get("i1")).toBe(2);
  });
  it("a truck return of 3 on 10/12 freezes only the gap, 2", () => {
    const out = freezeNeverBilled(
      [{ id: "i1", productId: "P", qty: 3 }],
      [line],
      basis({ L: 10 }),
      [],
    );
    expect(out.get("i1")).toBe(2);
  });
  it("the remaining cap: a split already frozen on the order comes off first", () => {
    const out = freezeNeverBilled(
      [{ id: "i2", productId: "P", qty: 1 }],
      [line],
      basis({ L: 10 }),
      [{ productId: "P", neverBilledQty: 2 }],
    );
    expect(out.get("i2")).toBe(0);
  });
  it("a no-row line (legacy, no evidence) has no gap: 0", () => {
    const out = freezeNeverBilled([{ id: "i1", productId: "P", qty: 4 }], [line], basis({}), []);
    expect(out.get("i1")).toBe(0);
  });
  it("a cancelled line has no gap", () => {
    const out = freezeNeverBilled(
      [{ id: "i1", productId: "P", qty: 2 }],
      [{ ...line, status: "CANCELLED" }],
      basis({ L: 10 }),
      [],
    );
    expect(out.get("i1")).toBe(0);
  });
  it("a line-named item is capped by its own line, not the product pool", () => {
    const lines = [line, { id: "M", productId: "P", qty: 5, status: "DELIVERED" }];
    const out = freezeNeverBilled(
      [{ id: "i1", productId: "P", qty: 4, sourceOrderItemId: "M" }],
      lines,
      basis({ L: 10, M: 5 }),
      [],
    );
    expect(out.get("i1")).toBe(0); // M delivered in full: no gap on M although L has 2
  });
  it("two items of one product share the pool, in order", () => {
    const out = freezeNeverBilled(
      [
        { id: "a", productId: "P", qty: 1 },
        { id: "b", productId: "P", qty: 5 },
      ],
      [line],
      basis({ L: 10 }),
      [],
    );
    expect([out.get("a"), out.get("b")]).toEqual([1, 1]);
  });
});

describe("B1458 the never-delivered line (SA-C W-1447 §A + A1)", () => {
  const unit = (qty: number, baseUnitLabel?: string) => unitWords({ baseUnitLabel }).baseFor(qty);
  it("qty 1 reads in the singular, verb, pronoun and unit together", () => {
    expect(neverDeliveredMessage({ qty: 1, name: "X", unit: unit(1), restocked: true })).toBe(
      "1 piece of X was never billed, so there's nothing to refund for it. It's back in stock.",
    );
  });
  it("qty 2 reads in the plural", () => {
    expect(neverDeliveredMessage({ qty: 2, name: "X", unit: unit(2), restocked: true })).toBe(
      "2 pieces of X were never billed, so there's nothing to refund for them. They're back in stock.",
    );
  });
  it("an item this receive did not restock gets no stock sentence (singular and plural)", () => {
    expect(neverDeliveredMessage({ qty: 2, name: "X", unit: unit(2), restocked: false })).toBe(
      "2 pieces of X were never billed, so there's nothing to refund for them.",
    );
    expect(neverDeliveredMessage({ qty: 1, name: "X", unit: unit(1), restocked: false })).toBe(
      "1 piece of X was never billed, so there's nothing to refund for it.",
    );
  });
  it("a snapshot with its own base label uses it", () => {
    expect(
      neverDeliveredMessage({ qty: 3, name: "X", unit: unit(3, "Tray"), restocked: true }),
    ).toBe(
      "3 trays of X were never billed, so there's nothing to refund for them. They're back in stock.",
    );
  });
});

describe("B1458 SA-1420: never billed means never CHARGED", () => {
  const line = { id: "L", productId: "P", qty: 12, status: "DELIVERED" };
  const inv = (byLine: Record<string, number>, unattributed: Record<string, number> = {}) => ({
    byLine: new Map(Object.entries(byLine)),
    unattributed: new Map(Object.entries(unattributed)),
  });
  it("(a) an invoice SENT for 12 before a short delivery of 10: nothing is never-billed", () => {
    expect(lineNeverBilled(line, basis({ L: 10 }), 12)).toBe(0);
    const out = freezeNeverBilled(
      [{ id: "i", productId: "P", qty: 2 }],
      [line],
      basis({ L: 10 }),
      [],
      inv({ L: 12 }),
    );
    expect(out.get("i")).toBe(0); // evidence-only: 2
  });
  it("(b) delivered 10 and invoiced 10: 2 never billed (unchanged)", () => {
    expect(lineNeverBilled(line, basis({ L: 10 }), 10)).toBe(2);
    const out = freezeNeverBilled(
      [{ id: "i", productId: "P", qty: 2 }],
      [line],
      basis({ L: 10 }),
      [],
      inv({ L: 10 }),
    );
    expect(out.get("i")).toBe(2);
  });
  it("(c) invoiced 11, delivered 10: 1 never billed, the other is refunded", () => {
    expect(lineNeverBilled(line, basis({ L: 10 }), 11)).toBe(1);
    const out = freezeNeverBilled(
      [{ id: "i", productId: "P", qty: 2 }],
      [line],
      basis({ L: 10 }),
      [],
      inv({ L: 11 }),
    );
    expect(out.get("i")).toBe(1);
  });
  it("an invoiced qty that names no line comes off its product's pool", () => {
    const out = freezeNeverBilled(
      [{ id: "i", productId: "P", qty: 2 }],
      [line],
      basis({ L: 10 }),
      [],
      inv({}, { P: 1 }),
    );
    expect(out.get("i")).toBe(1);
  });
  it("no invoice at all keeps the evidence gap (a never-invoiced order)", () => {
    expect(lineNeverBilled(line, basis({ L: 10 }))).toBe(2);
  });
});

/**
 * R-920 MINOR 1 (#4757): the shelf gap is a product figure (a SALE row names no line). A line-named item takes gap pieces
 * only beyond its own shipped figure, so a sibling line's gap is never frozen against a line whose own pieces were billed.
 */
describe("R-920 MINOR 1: a named line never takes a sibling line's gap", () => {
  const lines = [
    { id: "A", productId: "P", qty: 6, status: "DELIVERED" },
    { id: "B", productId: "P", qty: 0, status: "PENDING" },
  ];
  const kept = basis({ A: 6 });
  const inv = { byLine: new Map([["A", 6]]), unattributed: new Map<string, number>() };
  const gap = new Map([["P", 4]]);

  it("line A 6 kept and billed, line B lowered to 0, booked 10: a truck return of 4 naming A freezes 0", () => {
    const out = freezeNeverBilled(
      [{ id: "i", productId: "P", qty: 4, sourceOrderItemId: "A" }],
      lines,
      kept,
      [],
      inv,
      gap,
    );
    expect(out.get("i")).toBe(0); // before the fix: 4, refund 0.00 for 4 billed pieces
  });

  it("a return of 10 naming A freezes only the 4 beyond A's own 6", () => {
    const out = freezeNeverBilled(
      [{ id: "i", productId: "P", qty: 10, sourceOrderItemId: "A" }],
      lines,
      kept,
      [],
      inv,
      gap,
    );
    expect(out.get("i")).toBe(4);
  });

  it("an earlier live return of 6 naming A uses A's own figure up: a later 4 naming A are the gap", () => {
    const out = freezeNeverBilled(
      [{ id: "i", productId: "P", qty: 4, sourceOrderItemId: "A" }],
      lines,
      kept,
      [],
      inv,
      gap,
      new Map([["A", 6]]),
    );
    expect(out.get("i")).toBe(4);
  });

  it("the product's only live line keeps the whole gap (REG-B1531 short, named line)", () => {
    const out = freezeNeverBilled(
      [{ id: "i", productId: "P", qty: 4, sourceOrderItemId: "A" }],
      [lines[0]],
      kept,
      [],
      inv,
      gap,
    );
    expect(out.get("i")).toBe(4);
  });
});

describe("W-3157: more back than is still billed takes the unbilled pieces first", () => {
  /** An office truck return of one item: what `freezeNeverBilledSplit` passes down, in the line's unit. */
  const freeze = (
    line: { qty: number; delivered: number; billed: number; counted?: number; pack?: number },
    back: number,
  ) => {
    const f = line.pack ?? 1;
    return freezeNeverBilled(
      [{ id: "i", productId: "P", qty: back }],
      [{ id: "L", productId: "P", qty: line.qty, deliveredQty: line.delivered }],
      basis(line.counted === undefined ? {} : { L: line.counted }),
      [],
      { byLine: new Map([["L", line.billed]]), unattributed: new Map() },
      new Map(),
      new Map(),
      () => f,
      true,
      new Set(unbilledFirst(back * f, line.billed * f) ? ["i"] : []),
    ).get("i");
  };

  it("40 stamped, 6 billed: 6, 7, 34, 35, 40 back freeze 0, 7, 34, 34, 34", () => {
    const sale = { qty: 6, delivered: 40, billed: 6 };
    expect([6, 7, 34, 35, 40].map((back) => freeze(sale, back))).toEqual([0, 7, 34, 34, 34]);
  });

  it("guard: counted 8 of 10, billed 8, 9 back freezes nothing (a count says 2 never left)", () => {
    expect(freeze({ qty: 10, delivered: 8, counted: 8, billed: 8 }, 9)).toBe(0);
  });

  it("boxes of 12, 5 out, 2 billed: 3 and 4 boxes back freeze 3", () => {
    const sale = { qty: 2, delivered: 5, billed: 2, pack: 12 };
    expect([freeze(sale, 3), freeze(sale, 4)]).toEqual([3, 3]);
  });
});
