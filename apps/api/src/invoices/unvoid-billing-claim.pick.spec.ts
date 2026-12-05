import { groupClaimPieces, pickGroupLine, planInvoicedQtyAdjustment } from "./unvoid-billing-claim";

/** F2-pick (R-1643): the one line pick for an own-ambiguous line, by room, in both directions. */
describe("pickGroupLine (B1659 F2-pick)", () => {
  const line = (id: string, qty: number, invoicedQty: number) => ({
    id,
    productId: null,
    qty,
    invoicedQty,
  });
  const group = [line("x1", 3, 3), line("x2", 3, 0), line("x3", 3, 0)];

  it("+1 takes the FIRST line with qty - invoicedQty >= need, not the first line", () => {
    expect(pickGroupLine(group, 3, 1)?.id).toBe("x2");
    expect(pickGroupLine(group, 2, 1)?.id).toBe("x2");
  });

  it("+1 counts what this invoice already claims on the line by a precise link (held)", () => {
    expect(pickGroupLine(group, 2, 1, undefined, new Map([["x2", 2]]))?.id).toBe("x3");
  });

  it("-1 takes the FIRST line holding invoicedQty - floor >= need, the floor being what live invoices bill by link", () => {
    const full = [line("x1", 3, 3), line("x2", 6, 6)];
    expect(pickGroupLine(full, 3, -1)?.id).toBe("x1");
    expect(pickGroupLine(full, 3, -1, new Map([["x1", 3]]))?.id).toBe("x2");
  });

  it("a missing floor is 0", () => {
    expect(pickGroupLine([line("x1", 3, 2), line("x2", 3, 3)], 3, -1)?.id).toBe("x2");
  });

  it("falls back to group[0] when no line fits (+1: B299 then refuses; -1: the clamp applies)", () => {
    expect(pickGroupLine([line("x1", 3, 3), line("x2", 3, 3)], 3, 1)?.id).toBe("x1");
    expect(pickGroupLine([line("x1", 3, 0), line("x2", 3, 1)], 3, -1)?.id).toBe("x1");
  });

  it("an empty group picks nothing", () => {
    expect(pickGroupLine([], 3, 1)).toBeUndefined();
  });
});

/** F2-pick amendment (R-1645): one line if one fits, else a split in read order when the group's room covers it, else group[0]. */
describe("groupClaimPieces (B1659 F2-pick, R-1645)", () => {
  const line = (id: string, qty: number, invoicedQty: number) => ({
    id,
    productId: null,
    qty,
    invoicedQty,
  });
  const pieces = (p: Array<{ line: { id: string }; qty: number }>) =>
    p.map((x) => [x.line.id, x.qty]);

  it("first fit beats a split: rooms {1, 4} and need 4 give one piece on X2", () => {
    expect(pieces(groupClaimPieces([line("x1", 3, 2), line("x2", 4, 0)], 4, 1))).toEqual([
      ["x2", 4],
    ]);
  });

  it("splits in read order net of held: rooms {3, 3}, held {X1: 1}, need 4 give X1 2 and X2 2", () => {
    const group = [line("x1", 3, 0), line("x2", 3, 0)];
    expect(pieces(groupClaimPieces(group, 4, 1, undefined, new Map([["x1", 1]])))).toEqual([
      ["x1", 2],
      ["x2", 2],
    ]);
  });

  it("a short group is never split: rooms {1, 1} and need 4 give X1 with the whole 4", () => {
    expect(pieces(groupClaimPieces([line("x1", 3, 2), line("x2", 3, 2)], 4, 1))).toEqual([
      ["x1", 4],
    ]);
  });

  it("-1 splits down to each floor: invoiced {3, 3}, floors {1, 0}, need 5 give X1 2 and X2 3", () => {
    const group = [line("x1", 3, 3), line("x2", 3, 3)];
    expect(pieces(groupClaimPieces(group, 5, -1, new Map([["x1", 1]])))).toEqual([
      ["x1", 2],
      ["x2", 3],
    ]);
  });

  it("an empty group has no pieces", () => {
    expect(groupClaimPieces([], 3, 1)).toEqual([]);
  });
});

describe("planInvoicedQtyAdjustment -1 floor (R-1579 M1)", () => {
  it("a release never writes a line below its floor, the fallback line included", () => {
    const lines = [
      { id: "x1", productId: null, name: "Setup fee", qty: 3, invoicedQty: 3 },
      { id: "x2", productId: null, name: "Setup fee", qty: 6, invoicedQty: 0 },
    ];
    const plan = planInvoicedQtyAdjustment(
      [{ productId: null, qty: 3, orderItemId: null, description: "Setup fee" }],
      lines,
      -1,
      new Map([["x1", 3]]),
    );
    expect(plan).toEqual({ writes: [{ id: "x1", invoicedQty: 3 }] });
  });
});
