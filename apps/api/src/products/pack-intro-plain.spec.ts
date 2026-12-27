import type { PackUnit } from "@routeflow/types";
import { plainAsk, plainCount, plainOf, readPlain } from "./pack-intro-plain";

/** W-2213, amendment 3: the short list. 100 pieces came in at 10.00, 8 boxes of 5 went out at 55.00. */
type Move = Parameters<typeof plainOf>[0][number];
type Line = Parameters<typeof plainOf>[1][number];
const move = (
  type: string,
  quantity: number,
  unitCost = 0,
  reference: string | null = null,
): Move => ({
  type,
  quantity,
  unitCost,
  reference,
});
const bill = (quantity: number, unitCost: number, ref = "B1") =>
  move("PURCHASE", quantity, unitCost, ref);
const sale = (id: string, qty: number) => move("SALE", -qty, 0, `ORDER:${id}`);
const line = (orderId: string, qty: number, unitPrice = 55, own: object = {}): Line => ({
  orderId,
  qty,
  unitPrice,
  boxes: null,
  pieces: null,
  unitsPerBox: null,
  unitLabel: null,
  ...own,
});
const BASE = {
  moves: [bill(100, 10), sale("a", 8)],
  lines: [line("a", 8)],
  stock: 92,
  n: 5,
  costingMethod: "AVERAGE",
  intros: [] as object[],
  openCounts: 0,
};
/** The list as the save reads it, over a stand-in for the database. */
const read = (over: Partial<typeof BASE> = {}) => {
  const w = { ...BASE, ...over };
  const tx = {
    auditLog: { findMany: async () => w.intros },
    stockCountLine: { count: async () => w.openCounts },
    stockMovement: { findMany: async () => w.moves },
    orderItem: { findMany: async () => w.lines },
  };
  const product = { id: "p", currentStock: w.stock, costingMethod: w.costingMethod };
  return readPlain(tx as any, "t", product, w.n);
};

describe("the short list for a first box size (W-2213)", () => {
  it("the plain product is on it", async () => {
    expect(await read()).toEqual({ came: 100, went: 8, costs: [10], prices: [55] });
  });

  const adding = (m: Move) => ({ moves: [...BASE.moves, m], stock: 92 + m.quantity });
  const own = (o: object) => ({ lines: [line("a", 8, 55, o)] });
  it.each([
    [
      "1: asked before",
      { intros: [{ id: "i", createdAt: new Date(), meta: { reading: "piece" } }] },
    ],
    ["1: STANDARD cost", { costingMethod: "STANDARD" }],
    ["1: on an open count", { openCounts: 1 }],
    ["2: a box of 2", { n: 2 }],
    ["3: a return", adding(move("RETURN", 1))],
    ["3: a count or correction", adding(move("ADJUSTMENT", -2))],
    ["3: a typed cost", adding(move("COST_BASIS", 0, 9))],
    ["3: a landed cost", adding(move("LANDED_COST", 0))],
    ["3: opening stock, no bill", { moves: [move("PURCHASE", 100, 10), sale("a", 8)] }],
    ["4: more put back than came in at that cost", adding(bill(-5, 11))],
    ["5: bills in both units", adding(bill(20, 50))],
    ["5: a cost exactly 1.5 times the lowest", adding(bill(20, 15))],
    ["5: a receipt without a cost", adding(bill(20, 0))],
    ["6: a label", own({ unitLabel: "Each" })],
    ["6: a split", own({ boxes: 8, pieces: 0 })],
    ["6: a stored size of 12", own({ unitsPerBox: 12 })],
    ["6: a stored size of 1", own({ unitsPerBox: 1 })],
    ["7: the size was on when it sold", { moves: [bill(100, 10), sale("a", 40)], stock: 60 }],
    ["7: an order with no stock row", { lines: [line("a", 8), line("b", 1)] }],
    ["7: a sale on no order", adding(move("SALE", -1, 0, "acme"))],
    [
      "7: a sale on no order that was undone",
      { moves: [...BASE.moves, move("SALE", -1), move("SALE", 1)] },
    ],
    [
      "8: sales in both units",
      { ...adding(sale("b", 1)), lines: [line("a", 8), line("b", 1, 11)] },
    ],
    ["8: a free line", { ...adding(sale("b", 1)), lines: [line("a", 8), line("b", 1, 0)] }],
    ["9: the rows don't give the stock", { stock: 93 }],
  ] as [string, Partial<typeof BASE>][])("S-10: rule %s: not on the list", async (_, over) => {
    expect(await read(over)).toBeNull();
  });

  it("S-10: the ledger's own replay correction doesn't count", async () => {
    expect(await read(adding(move("COST_BASIS", 0, 10, "RECOMPUTE:x")))).not.toBeNull();
  });

  const ask = (over: Partial<Parameters<typeof plainAsk>[1]> = {}, from = BASE) =>
    plainAsk(plainOf(from.moves, from.lines, from.stock)!, {
      n: 5,
      boxPrice: 55,
      priceTyped: false,
      stock: from.stock,
      cost: 10,
      seesCost: true,
      ...over,
    });

  it("S-12: a put-back receipt is skipped", async () => {
    const back = [bill(20, 50), bill(-20, 50), bill(100, 10), sale("a", 8)];
    expect(await read({ moves: back })).toMatchObject({ came: 100, went: 8, costs: [10] });
    const rows = ask({}, { ...BASE, moves: back })!.rows;
    expect(rows.map((r) => r.suggested)).toEqual(["piece", "box"]);
  });

  it("S-5: a price that may be for one piece fills in nothing", () => {
    const boxes = { ...BASE, moves: [bill(20, 50), sale("a", 8)], stock: 12 };
    expect(ask({}, boxes)!.rows.map((r) => r.suggested)).toEqual([null, null]);
    expect(ask({ priceTyped: true }, boxes)!.rows.map((r) => r.suggested)).toEqual(["box", "box"]);
  });

  it("S-6: the same answer on both lines gives today's two figures", () => {
    const same = ask()!.outcomes.filter((o) => o.received === o.sold);
    expect(same.map((o) => [o.stock, o.average])).toEqual([
      [92, 10],
      [460, 2],
    ]);
  });

  it("a cost or price that fits both units, or neither, leaves its line empty", () => {
    const odd = { ...BASE, moves: [bill(100, 13.75), sale("a", 8)], lines: [line("a", 8, 20)] };
    expect(ask({ priceTyped: true }, odd)!.rows.map((r) => r.suggested)).toEqual([null, null]);
  });

  it("everything put back: nothing to tell apart, so today's question", () => {
    const none = { ...BASE, moves: [bill(20, 50), bill(-20, 50)], lines: [], stock: 0 };
    expect(ask({}, none)).toBeUndefined();
  });

  it("S-13: nothing came in, 28 sold: today's question, which asks about the cost", () => {
    const sold = { ...BASE, moves: [sale("a", 28)], lines: [line("a", 28)], stock: -28 };
    expect(ask({}, sold)).toBeUndefined();
  });

  it("nothing sold: one line, and its two answers stand for both", () => {
    const { rows, outcomes } = ask({}, { ...BASE, moves: [bill(100, 10)], lines: [], stock: 100 })!;
    expect(rows.map((r) => r.side)).toEqual(["received"]);
    expect(outcomes.map((o) => [o.received, o.sold, o.stock])).toEqual([
      ["piece", "piece", 100],
      ["box", "box", 500],
    ]);
  });

  it("S-11: the right count is always among the four, over 60,000 made-up products", () => {
    let seed = 4242;
    const upTo = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    const cents = (v: number) => Math.round(v * 100) / 100 || 0.01;
    const units: PackUnit[] = ["piece", "box"];
    let listed = 0;
    const missing: unknown[] = [];
    for (let i = 0; i < 60_000; i += 1) {
      const n = 3 + upTo(22);
      const price = 1 + upTo(40);
      const cost = price * (0.05 + upTo(90) / 100);
      const boxOff = 1 - upTo(36) / 100; // a box up to 35% cheaper than its pieces
      const kind = upTo(7);
      const [inUnit, outUnit] = [units[upTo(2)], units[upTo(2)]];
      const moves: Move[] = [];
      const lines: Line[] = [];
      let [stock, shelf] = [0, 0];
      const add = (m: Move, pieces: number) => {
        moves.push(m);
        stock += m.quantity;
        shelf += pieces;
      };
      for (let k = upTo(3); k >= 0; k -= 1) {
        const unit = kind === 1 ? units[upTo(2)] : inUnit;
        const f = unit === "box" ? n : 1;
        const [q, each] = [
          10 + upTo(200),
          cents(cost * (f > 1 ? f * boxOff : 1) * (1 + upTo(15) / 100)),
        ];
        add(bill(q, each, `B${k}`), q * f);
        if (upTo(4) === 0) {
          add(bill(-q, each, `B${k}`), -q * f);
          add(bill(q * f, Math.round((each / f) * 1e4) / 1e4 || 0.0001, `B${k}`), q * f);
        }
      }
      for (let k = upTo(5); k > 0; k -= 1) {
        const unit = kind === 2 ? units[upTo(2)] : outUnit;
        const f = unit === "box" ? n : 1;
        const [q, id] = [1 + upTo(9), `o${k}`];
        const each = cents(price * (f > 1 ? f * boxOff : 1) * (1 - upTo(20) / 100));
        const odd = kind > 2 && upTo(2) === 0;
        if (odd && kind === 3) {
          // sold while the size was on: the row is in pieces
          add(sale(id, q * n), -q * n);
          lines.push(line(id, q, each));
        } else if (odd && kind === 4) {
          add(sale(id, 12), -12);
          lines.push(line(id, 12, each, { unitLabel: "Case", boxes: 1, unitsPerBox: 12 }));
        } else {
          add(sale(id, q), -q * f);
          lines.push(line(id, q, each, odd && kind === 5 ? { unitsPerBox: 1 } : {}));
        }
      }
      if (kind === 6) add(move("ADJUSTMENT", -1 - upTo(5)), -1);
      const p = plainOf(moves, lines, stock);
      if (!p) continue;
      listed += 1;
      const counts = units.flatMap((r) => units.map((s) => plainCount(p, n, r, s)));
      if (!counts.includes(shelf)) missing.push({ n, moves, lines, shelf, counts });
    }
    expect(listed).toBeGreaterThan(20_000);
    expect(missing.slice(0, 3)).toEqual([]);
  });
});
