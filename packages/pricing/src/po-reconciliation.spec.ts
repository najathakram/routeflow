import { billLinesFromPO } from "./po-bill-lines";
import { buildPOLine } from "./po-line";
import { computeLineSubtotal, round4 } from "./pricing";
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
  it("W-3632: values pieces above the order, and leaves every figure at or below it", () => {
    const at = (qtyReceived: number) =>
      row([po({ qtyOrdered: 10, unitCost: "2.0000", totalCost: "20.00", qtyReceived })]).received
        .value;
    expect([4, 10, 12].map(at)).toEqual([8, 20, 24]);
    const cases = (qtyReceived: number) =>
      row([
        po({ qtyOrdered: 12, unitCost: "5.0000", totalCost: "60.00", packSize: 12, qtyReceived }),
      ]).received.value;
    expect([10, 12, 14].map(cases)).toEqual([50, 60, 70]);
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
  const hidden = (p: object[], b: object[]) => row(p, b).variance.valueWithinCent;

  it("12 a case, 11.00 billed 11.0004 x 100: no label, +0.04 in Rounding, total is rounding", () => {
    const r = rec([line(12, 11)], [billed(12, 11.0004)]);
    expect(r.rows[0].variance).toMatchObject({ value: 0.04, valueWithinCent: true });
    expect(r.totals).toMatchObject({ variance: 0.04, roundingCents: 4, roundingOnly: true });
  });
  it("the filled price on the order, the whole price on the bill: the same", () => {
    const r = rec([line(12, 11.0004)], [billed(12, 11)]);
    expect([r.rows[0].variance.valueWithinCent, r.totals.roundingOnly]).toEqual([true, true]);
  });
  it("1 cent in all (25 cases) and several such products: the total is rounding", () => {
    const one = rec([line(12, 11, 25)], [billed(12, 11.0004, 25)]);
    expect(one.totals).toMatchObject({ variance: 0.01, roundingCents: 0, roundingOnly: true });
    const q = (x: object) => ({ ...x, productId: "q" });
    const two = rec(
      [line(12, 11), q(line(12, 11, 25))],
      [billed(12, 11.0004), q(billed(12, 11.0004, 25))],
    );
    expect(two.totals).toMatchObject({ variance: 0.05, roundingOnly: true });
  });
  it.each([
    [100, 10.004],
    [100, 10.0049],
    [144, 9.995],
  ])("a typed fraction stays: %i a case, 10.00 billed %d x 1000", (pack, price) => {
    const r = rec([line(pack, 10, 1000)], [billed(pack, price, 1000)]);
    expect(r.rows[0].variance.valueWithinCent).toBe(false);
    expect(r.totals.roundingOnly).toBeUndefined();
  });
  it("a typed fraction stays: 24 a case, 12.00 billed 12.001; 0.00 billed 0.004", () => {
    expect(hidden([line(24, 12, 500)], [billed(24, 12.001, 500)])).toBe(false);
    expect(hidden([line(144, 0, 1000)], [billed(144, 0.004, 1000)])).toBe(false);
  });
  it.each([
    [200, 0.79, 200, 1, 0.004],
    [1000, 9.96, 100, 1, 0.01],
    [1000, 9.96, 100, 10, 0.1],
    [1000, 10.04, 100, 1, 0.01],
  ])("billed in another unit stays: %i at %d, billed by %i", (pack, price, cases, per, at) => {
    const b = [billed(per, at, (pack * cases) / per)];
    expect(hidden([line(pack, price, cases)], b)).toBe(false);
  });
  it.each([
    [144, 9.9936, 10],
    [144, 10, 9.9936],
    [144, 9.9936, 9.99],
    [200, 0.8, 0.79],
  ])("two whole prices share the stored cost: %i a case, %d billed %d", (pack, po1, at) => {
    expect(hidden([line(pack, po1)], [billed(pack, at)])).toBe(false);
  });
  it.each([
    [12, 10.01],
    [144, 9.99],
  ])("a real cent stays: %i a case, 10.00 billed %d", (pack, price) => {
    expect(hidden([line(pack, 10)], [billed(pack, price)])).toBe(false);
  });
  it("one real cent among rounding keeps master's row and Rounding", () => {
    const r = rec([line(12, 11)], [billed(12, 11.0004, 99), billed(12, 11.01, 1)]);
    expect(r.rows[0].variance).toMatchObject({ value: 0.05, valueWithinCent: false });
    expect(r.totals.roundingCents).toBe(0);
  });
  it("real cents up and down do not net away", () => {
    const b = [billed(12, 11.0004, 90), billed(12, 11.01, 5), billed(12, 10.99, 5)];
    expect(hidden([line(12, 11)], b)).toBe(false);
  });
  it("rounding on one product and a real difference on another: the total is not rounding", () => {
    const q = (x: object) => ({ ...x, productId: "q" });
    const r = rec([line(12, 11), q(line(12, 10))], [billed(12, 11.0004), q(billed(12, 9.99))]);
    expect(r.totals.roundingOnly).toBeUndefined();
  });
  it("a quantity difference keeps master's label: 14399 received, 100 cases billed", () => {
    const l = { ...line(144, 1), qtyReceived: 14399 };
    expect(row([l], [billed(144, 0.9936)]).variance.valueWithinCent).toBe(false);
  });
  it.each([
    [77, 0.7262, 0.72],
    [112, 2.3688, 2.3744],
  ])("more than half a cent a case stays: %i a case, ordered %d, billed %d", (pack, po1, at) => {
    expect(hidden([line(pack, po1, 4)], [billed(pack, at, 4)])).toBe(false);
  });
  it("KNOWN LIMIT until W-3069: a typed 1.6595 stores what the filled 1.6596 stores", () => {
    // 9 a case, 50 cases, billed 1.66: the label goes; the amount stays in Rounding and the total
    const r = rec([line(9, 1.6595, 50)], [billed(9, 1.66, 50)]);
    expect(line(9, 1.6595, 50).totalCost).toBe(line(9, 1.6596, 50).totalCost);
    expect(r.rows[0].variance).toMatchObject({ value: 0.02, valueWithinCent: true });
    expect(r.totals).toMatchObject({ variance: 0.02, roundingCents: 2 });
  });
  // a typed order price near one side that stores the same total as the bill's other side
  it("no hidden difference is over 0.005 a case, over and under, whole or filled bill", () => {
    const tooBig: string[] = [];
    const seen = new Set<string>();
    const prices = [72, 237, ...Array.from({ length: 16 }, (_, i) => 50 + i * 194)];
    for (const pack of [9, 24, 77, 101, 112, 144, 151, 193]) {
      for (const c of prices) {
        const whole = c / 100;
        const filled = round4(round4(whole / pack) * pack);
        for (const n of [2, 4, 13, 50, 61, 99]) {
          for (const [kind, near, at] of [
            ["whole", filled, whole],
            ["filled", whole, filled],
          ] as const) {
            // every typed price out to more than half a cent, whatever total it stores
            for (let k = -55; k <= 55; k++) {
              const typed = round4(near + k / 1e4);
              if (typed === at || typed === near) continue;
              const po1 = line(pack, typed, n);
              const { variance: v } = row([po1], [billed(pack, at, n)]);
              if (!v.valueWithinCent || Math.abs(v.value) <= 0.01) continue;
              seen.add(`${kind} ${at > typed ? "over" : "under"}`);
              // only the known limit may hide: within half a cent a case AND the same stored total
              if (
                Math.abs(at - typed) > 0.005 + 1e-9 ||
                po1.totalCost !== line(pack, near, n).totalCost
              )
                tooBig.push(`${pack} ${typed} ${at} ${n}`);
            }
          }
        }
      }
    }
    expect(tooBig).toEqual([]);
    expect(seen.size).toBe(4);
  });
  const q = (x: object) => ({ ...x, productId: "q" });
  const got = (l: ReturnType<typeof line>, cases: number) => ({
    ...l,
    qtyReceived: cases * l.packSize!,
  });
  // product p is pure rounding (+0.04); q holds a real or unsure difference
  const beside = (po2: object[], b2: object[]) =>
    rec([line(12, 11), ...po2.map(q)], [billed(12, 11.0004), ...b2.map(q)]).totals;

  it.each([
    ["99 received, 100 billed, money 0", [got(line(12, 11), 99)], [billed(12, 10.89)]],
    [
      "a cent over and a cent under",
      [line(12, 11)],
      [billed(12, 11.01, 50), billed(12, 10.99, 50)],
    ],
    ["free goods, 4 received, 5 billed", [got(line(12, 0, 5), 4)], [billed(12, 0, 5)]],
    ["a 5.00 bill line that is not on the order", [], [bill({ qty: 1, unitCost: 5 })]],
  ])("the total stays coloured beside %s", (_name, po2, b2) => {
    expect(beside(po2, b2).roundingOnly).toBeUndefined();
  });
  it("an exact product beside a pure rounding one: the total is rounding", () => {
    expect(beside([line(12, 11)], [billed(12, 11)]).roundingOnly).toBe(true);
    // with no difference at all, nothing is sent
    expect(rec([line(12, 11)], [billed(12, 11)]).totals.roundingOnly).toBeUndefined();
  });
  it("ten products at 12.0049 against 12.00 keep the total coloured", () => {
    const ids = Array.from({ length: 10 }, (_, i) => `p${i}`);
    const { totals } = rec(
      ids.map((productId) => ({ ...line(12, 12, 1), productId })),
      ids.map((productId) => ({ ...billed(12, 12.0049, 1), productId })),
    );
    expect(totals.variance).toBe(0.05);
    expect(totals.roundingOnly).toBeUndefined();
  });
  it("part received, pure rounding of a cent: uncoloured (never shorten rest to diff - off)", () => {
    const { totals } = rec([got(line(48, 11.568, 8), 6)], [billed(48, 11.57, 6)]);
    expect(totals).toMatchObject({ variance: 0.01, roundingOnly: true });
  });
  it("W-3632: 110 received of 100 ordered is judged like 100 of 100, a real cent keeps the label", () => {
    expect(hidden([got(line(12, 11), 110)], [billed(12, 11.0004, 110)])).toBe(true);
    expect(hidden([got(line(12, 11), 110)], [billed(12, 11.01, 110)])).toBe(false);
  });
  it("the order's total must be what its side of the rounding stores: 96 a case, 1000 cases", () => {
    expect(hidden([line(96, 38.5057, 1000)], [billed(96, 38.51, 1000)])).toBe(false);
    expect(hidden([line(96, 38.5099, 1000)], [billed(96, 38.5056, 1000)])).toBe(false);
  });
  it("a bill at a filled price the order's total does not store stays unsure", () => {
    // 1 of 10 cases: the money matches to the cent, the typed prices do not
    expect(
      beside([got(line(96, 38.509, 10), 1)], [billed(96, 38.5056, 1)]).roundingOnly,
    ).toBeUndefined();
  });
  it("another pack keeps the label", () => {
    expect(hidden([line(12, 11)], [billed(24, 22.0008, 50)])).toBe(false);
  });
  it("a quantity difference worth under a cent keeps the label", () => {
    const l = { ...line(12, 0.11), qtyReceived: 1199 };
    expect(hidden([l], [billed(12, 0.1104)])).toBe(false);
  });
  it("a bill line at the order's own filled price counts as exact", () => {
    const r = rec([line(12, 11.0004, 130)], [billed(12, 11), billed(12, 11.0004, 30)]);
    expect(r.rows[0].variance).toMatchObject({ value: -0.04, valueWithinCent: true });
  });
  it("a bill line at the order's own whole price counts as exact", () => {
    const r = rec([line(12, 11)], [billed(12, 11.0004, 50), billed(12, 11, 50)]);
    expect(r.rows[0].variance).toMatchObject({ value: 0.02, valueWithinCent: true });
    expect(r.totals.roundingCents).toBe(2);
  });
  it("a typed price is not exact because the total stores the filled one", () => {
    expect(hidden([line(12, 11.0004)], [billed(12, 11, 99), billed(12, 11.001, 1)])).toBe(false);
  });
  it("without a rounding line the received cents of several lines keep master's label", () => {
    // five half cases at 1.01: each received value rounds up
    const l = { ...line(12, 1.01, 1), qtyReceived: 6 };
    expect(hidden([l, l, l, l, l], [billed(12, 1.01, 2.5)])).toBe(false);
  });
  it("a free line with no stored total stays unsure", () => {
    const free = { ...got(line(12, 0, 1), 1), totalCost: null };
    expect(beside([free], [billed(12, 0, 1)]).roundingOnly).toBeUndefined();
  });
  it("two prices with the same stored cost on the order keep the label", () => {
    const r = [line(12, 11), line(12, 11.0004, 30)];
    expect(hidden(r, [billed(12, 11.0004, 130)])).toBe(false);
  });
  it("KNOWN LIMIT until W-3069: the same typed price on two lines adds up", () => {
    const l = line(101, 10.615, 99);
    const r = rec([l, l], [billed(101, 10.62, 198)]);
    expect(r.rows[0].variance).toMatchObject({ value: 0.98, valueWithinCent: true });
    expect(r.totals).toMatchObject({ variance: 0.98, roundingCents: 98 });
  });
  it("two order lines at one price: no label", () => {
    const r = row([line(12, 11), line(12, 11, 50)], [billed(12, 11.0004, 150)]);
    expect(r.variance).toMatchObject({ value: 0.06, valueWithinCent: true });
  });
  it("two prices on the order keep the label", () => {
    const r = [line(12, 11), line(12, 12, 50)];
    expect(hidden(r, [billed(12, 11.0004), billed(12, 12, 50)])).toBe(false);
  });
  it("prices a fraction of a cent apart never net a real 2 cents away", () => {
    // 59.7168 typed on two lines; their stored totals give 59.71667 and 59.715 a case
    const lines = [line(144, 59.7168, 21), line(144, 59.7168, 2)];
    expect(hidden(lines, [billed(144, 59.71, 21), billed(144, 59.7268, 2)])).toBe(false);
  });
});
