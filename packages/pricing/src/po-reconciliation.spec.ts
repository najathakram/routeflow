import { billLinesFromPO } from "./po-bill-lines";
import { buildPOLine } from "./po-line";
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
    expect(row([po()], [bill()]).variance).toEqual({
      qty: 0,
      value: 0,
      valueWithinCent: true,
      qtyMatched: true,
    });
    expect(row([po({ qtyReceived: 80 })], [bill()]).variance).toEqual({
      qty: 20,
      value: 20,
      valueWithinCent: false,
      qtyMatched: false,
    });
  });
  it("an under-billed line is negative, via integer cents", () => {
    const r = rec([po()], [bill({ qty: 90 })]);
    expect(r.rows[0].variance).toEqual({
      qty: -10,
      value: -10,
      valueWithinCent: false,
      qtyMatched: false,
    });
    expect(r.totals.variance).toBe(-10);
  });
  it("a variance within one cent keeps its exact cents, flagged within", () => {
    const r = row([po({ qtyReceived: 1, totalCost: null })], [bill({ qty: 1, unitCost: 1.01 })]);
    expect([r.variance.value, r.variance.valueWithinCent, r.billed.value]).toEqual([
      0.01,
      true,
      1.01,
    ]);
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
  it("a negative discount and a deposit return keep signed cents; totals still balance", () => {
    const b = [
      bill(),
      bill({ productId: null, qty: 1, unitCost: -5 }),
      bill({ qty: 1, unitCost: -3 }),
    ];
    const r = rec([po({ qtyReceived: 100 })], b);
    expect([r.rows[0].billed.value, r.notOnPo[0].value, r.totals.billed]).toEqual([97, -5, 92]);
    expect(r.totals.variance).toBe(r.totals.billed - r.totals.received);
    expect(r.totals.variance).toBe(-8);
  });
  it("received pro-rates the STORED total: a partial boxed receipt billed by billLinesFromPO is 0", () => {
    const l = {
      qtyOrdered: 36,
      unitCost: "0.3053",
      totalCost: "10.99",
      packSize: 12,
      qtyReceived: 18,
    };
    const bills = billLinesFromPO([{ ...l, productId: "p1", totalCost: "10.99" }] as never);
    const r = row([po(l)], bills);
    expect([r.variance.value, r.received.value]).toEqual([0, 5.5]);
  });
  it("a piece line with a stored total pro-rates it, not qty x unitCost", () => {
    const l = { qtyOrdered: 3, qtyReceived: 1, unitCost: "0.3350", totalCost: "1.00" };
    expect(row([po(l)]).received.value).toBe(0.33);
    expect(row([po({ ...l, qtyReceived: 3 })]).received.value).toBe(1);
  });
  it("a null-total case line falls back to the derived case cost", () => {
    const r = row([po({ ...case12, totalCost: null, qtyReceived: 30 })]);
    expect(r.received.value).toBe(
      computeLineSubtotal({ unitPrice: 11.0004, qty: 2, boxes: 2, pieces: 6, unitsPerBox: 12 }),
    );
  });
  it("a lot line (2 boxes + 6 pieces) converts at its pack and flags qtyMatched", () => {
    const lot = bill({ qty: 1, unitCost: 27.5, packSize: 30, unitLabel: "2 Boxes + 6 Pieces" });
    const r = row([po({ ...case12, qtyReceived: 30 })], [lot]);
    expect([r.billed.qty, r.variance.qtyMatched, r.variance.valueWithinCent]).toEqual([
      30,
      true,
      true,
    ]);
    expect(row([po({ qtyReceived: 80 })], [bill()]).variance.qtyMatched).toBe(false);
  });
  it("a qty-0 bill line is counted like billLinesTotal does (as 1)", () => {
    expect(row([po()], [bill({ qty: 0, unitCost: 4 })]).billed).toEqual({ qty: 1, value: 4 });
  });
  it("roundingCents = total variance - rows - notOnPo, and the footer adds up", () => {
    const sum = (r: ReturnType<typeof rec>) =>
      r.rows.reduce((a, x) => a + Math.round(x.variance.value * 100), 0) +
      r.notOnPo.reduce((a, x) => a + Math.round(x.value * 100), 0);
    const stray = (c: number) => bill({ productId: null, qty: 1, unitCost: c });
    const sub = rec([po()], [bill(), stray(0.335), stray(0.335)]);
    expect(sub.totals.roundingCents).toBe(-1);
    expect(sum(sub) + sub.totals.roundingCents).toBe(Math.round(sub.totals.variance * 100));
    const b = [
      bill(),
      bill({ productId: null, qty: 1, unitCost: -5 }),
      bill({ qty: 1, unitCost: -3 }),
    ];
    const neg = rec([po()], b);
    expect(neg.totals.roundingCents).toBe(0);
    expect(sum(neg) + neg.totals.roundingCents).toBe(Math.round(neg.totals.variance * 100));
  });
});

// W-3081: a case price stored as a 4 dp cost per piece is not over- or under-billing
describe("reconcilePoLines: case-price rounding", () => {
  const line = (packSize: number, caseCost: number, cases = 100) => {
    const l = buildPOLine({ packSize, caseCost, cases });
    return { productId: "p1", ...l, qtyReceived: l.qtyOrdered };
  };
  const billed = (packSize: number, unitCost: number, qty = 100) =>
    bill({ packSize, unitCost, qty });

  it("12 a case, 11.00 billed 11.0004 x 100: no label, +0.04 in Rounding", () => {
    const r = rec([line(12, 11)], [billed(12, 11.0004)]);
    expect(r.rows[0].variance).toMatchObject({ value: 0.04, valueWithinCent: true });
    expect([r.totals.variance, r.totals.roundingCents]).toEqual([0.04, 4]);
  });
  it("the other direction: 9.9936 ordered, 10.00 billed at 144 a case, both ways", () => {
    expect(row([line(144, 9.9936)], [billed(144, 10)]).variance.valueWithinCent).toBe(true);
    expect(row([line(144, 10)], [billed(144, 9.9936)]).variance.valueWithinCent).toBe(true);
  });
  it.each([
    [12, 10.01],
    [12, 9.99],
    [144, 10.01],
    [144, 9.99],
    [200, 9.99],
  ])("a real cent stays labelled: %i a case, 10.00 billed %d", (pack, price) => {
    expect(row([line(pack, 10)], [billed(pack, price)]).variance.valueWithinCent).toBe(false);
  });
  it("from 200 a case rounding can be a cent: the label stays", () => {
    expect(row([line(200, 0.8)], [billed(200, 0.79)]).variance.valueWithinCent).toBe(false);
  });
  it("two order lines at one price: no label", () => {
    const r = row([line(12, 11), line(12, 11, 50)], [billed(12, 11.0004, 150)]);
    expect(r.variance).toMatchObject({ value: 0.06, valueWithinCent: true });
  });
  it("two prices on the order keep the label", () => {
    const r = row([line(12, 11), line(12, 12, 50)], [billed(12, 11.0004), billed(12, 12, 50)]);
    expect(r.variance.valueWithinCent).toBe(false);
  });
  it("prices a fraction of a cent apart never net a real 2 cents away", () => {
    // 59.7168 typed on two lines; their stored totals give 59.71667 and 59.715 a case
    const r = row(
      [line(144, 59.7168, 21), line(144, 59.7168, 2)],
      [billed(144, 59.71, 21), billed(144, 59.7268, 2)],
    );
    expect(r.variance.valueWithinCent).toBe(false);
  });
});
