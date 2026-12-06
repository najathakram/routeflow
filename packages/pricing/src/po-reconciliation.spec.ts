import { computeLineSubtotal } from "./pricing";
import { reconcilePoLines } from "./po-reconciliation";

const po = (o = {}) => ({
  productId: "p1",
  qtyOrdered: 100,
  qtyReceived: 100,
  unitCost: "1.0000",
  totalCost: "100.00",
  ...o,
});
const bill = (o = {}) => ({ productId: "p1", qty: 100, unitCost: 1, ...o });
const rec = (p: object[], b: object[] = []) => reconcilePoLines(p as never, b as never);
const row = (p: object[], b: object[] = []) => rec(p, b).rows[0];
const case12 = { qtyOrdered: 120, unitCost: "0.9167", totalCost: "110.00", packSize: 12 };

describe("reconcilePoLines", () => {
  it("prorates a received case line: pack 12, case 11.00, 30 pcs = 27.50", () => {
    const r = row([po({ ...case12, qtyReceived: 30 })]);
    expect(r.received).toEqual({ qty: 30, value: 27.5 });
    expect(r.received.value).toBe(
      computeLineSubtotal({ unitPrice: 11, qty: 2, boxes: 2, pieces: 6, unitsPerBox: 12 }),
    );
  });
  it("does not drift a 1,000-case line stored at 11,000.00 to 11,000.40", () => {
    const r = row([
      po({ ...case12, qtyOrdered: 12000, qtyReceived: 12000, totalCost: "11000.00" }),
    ]);
    expect([r.ordered.value, r.received.value]).toEqual([11000, 11000]);
  });
  it("rounds a half cent away from zero on a piece line (2.135 -> 2.14)", () => {
    expect(
      row([po({ qtyOrdered: 1, qtyReceived: 1, unitCost: "2.1350", totalCost: null })]).received
        .value,
    ).toBe(2.14);
  });
  it("totals are the sum of the rounded line values", () => {
    const l = { qtyReceived: 1, unitCost: "0.3350", totalCost: null };
    const r = rec([po({ productId: "a", ...l }), po({ productId: "b", ...l })]);
    expect(r.rows.map((x) => x.received.value)).toEqual([0.34, 0.34]);
    expect(r.totals.received).toBe(0.68);
  });
  it("aggregates a repeated product into one row with poLineCount 2", () => {
    const r = row([po({ qtyReceived: 10 }), po({ qtyReceived: 5 })]);
    expect([r.poLineCount, r.ordered, r.received]).toEqual([
      2,
      { qty: 200, value: 200 },
      { qty: 15, value: 15 },
    ]);
  });
  it("converts a bill line of 5 boxes + 2 pieces at its own factor", () => {
    const r = row([po()], [bill({ qty: 5, unitCost: 12, packSize: 12 }), bill({ qty: 2 })]);
    expect(r.billed).toEqual({ qty: 62, value: 62 });
  });
  it("billed = received is zero; billed 100 vs received 80 is +20 qty and +20.00", () => {
    expect(row([po()], [bill()]).variance).toEqual({ qty: 0, value: 0, within: true });
    expect(row([po({ qtyReceived: 80 })], [bill()]).variance).toEqual({
      qty: 20,
      value: 20,
      within: false,
    });
  });
  it("an under-billed line is negative, via integer cents", () => {
    const r = rec([po()], [bill({ qty: 90 })]);
    expect(r.rows[0].variance).toEqual({ qty: -10, value: -10, within: false });
    expect(r.totals.variance).toBe(-10);
  });
  it("a variance within one cent keeps its exact cents, flagged within", () => {
    const r = row([po({ qtyReceived: 1, totalCost: null })], [bill({ qty: 1, unitCost: 1.01 })]);
    expect([r.variance.value, r.variance.within, r.billed.value]).toEqual([0.01, true, 1.01]);
  });
  it("a null or unknown product lands in notOnPo", () => {
    const r = rec(
      [po()],
      [
        bill(),
        bill({ productId: null, qty: 1, unitCost: 7 }),
        bill({ productId: "zz", qty: 2, unitCost: 3 }),
      ],
    );
    expect(r.notOnPo).toEqual([
      { productId: null, qty: 1, value: 7 },
      { productId: "zz", qty: 2, value: 6 },
    ]);
    expect(r.totals.billed).toBe(113);
  });
  it("totals.variance equals billed total - received total, notOnPo included", () => {
    const p = [po({ productId: "a", qtyReceived: 3 }), po({ productId: "b", qtyReceived: 1 })];
    const r = rec(p, [
      bill({ productId: "a", qty: 2.5 }),
      bill({ productId: "x", qty: 1, unitCost: 0.4 }),
    ]);
    expect(r.totals.variance).toBe(r.totals.billed - r.totals.received);
    expect(r.totals.variance).toBe(-1.1);
  });
});
