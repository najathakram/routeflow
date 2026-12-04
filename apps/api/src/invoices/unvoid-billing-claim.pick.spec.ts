import { pickGroupLine } from "./unvoid-billing-claim";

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
