import { Design, World, chains, kinds, stories } from "../../test/line-stock-model.js";
import {
  countLineStock,
  moveLineStock,
  returnablePieces,
  type StockBook,
  type StockPart,
  type StockStep,
} from "./line-stock";

/**
 * W-3466: `moveLineStock` is the ruled model (`test/line-stock-model.js`, class Design) in TypeScript.
 * Every step the model takes, `moveLineStock` takes too, and every figure must be the same.
 * The model knows one step per save, whole pieces and sales that have the product. The rest is
 * judged by a plain sum, in the last block.
 */
const emptyBook = (): StockBook => ({
  lines: [],
  sales: [],
  returns: [],
  found: [],
  look: null,
  lookMisses: 0,
});

/** What a caller does: puts the order's own figures in the book before each step. */
function withPapers(book: StockBook, w: any): StockBook {
  return {
    ...book,
    lines: book.lines.map((l) => ({ ...l, billed: w.line(l.id).q, delivered: w.line(l.id).d })),
    sales: book.sales.map((s) => ({
      ...s,
      delivered: w.sale(Number(s.id)).status === "DELIVERED",
    })),
  };
}

function stepOf(e: any, p: any, at: number): StockStep {
  const saleId = String(e.sale);
  const pieces = { lineId: e.line, change: p };
  switch (e.k) {
    case "sale":
    case "add":
      return { kind: "newLine", saleId, lineId: e.line, pieces: e.q, at };
    case "raise":
      return { kind: "raise", ...pieces, pieces: e.r };
    case "cut":
      return {
        kind: "cut",
        ...pieces,
        pieces: e.c,
        answer: { keeps: "kept", back: "back" }[e.how as string] as "kept" | "back" | undefined,
      };
    case "later":
      return { kind: e.how === "never" ? "neverLeft" : "customerHas", lineId: e.line };
    case "ret":
      return {
        kind: "return",
        change: p === "other" ? "all" : p,
        paper: {
          id: String(e.id),
          saleId,
          lineId: e.line ?? null,
          pieces: e.n,
          restock: !!e.restock,
          at,
          counted: false,
          alreadyBack: [],
          took: [],
          onTruck: 0,
        },
      };
    case "undo":
      return { kind: "undoReturns", ids: e.ids.map(String), change: p?.out };
    case "takeBack":
      return { kind: "takeBack", saleId };
    default:
      return { kind: "saveOnly", saleId };
  }
}

/** Each kind of step has its own reasons, and a row today's code doesn't write is marked. */
const reasons: Record<StockStep["kind"], StockPart["why"][]> = {
  newLine: ["goods"],
  raise: ["goods", "stillOut", "billedAgain", "onReturn", "counted", "changed"],
  cut: ["goods", "kept", "counted", "onReturn", "changed"],
  neverLeft: ["goods", "alreadyBack", "onReturn"],
  customerHas: ["kept", "onReturn"],
  return: ["goods", "alreadyBack", "changed"],
  undoReturns: ["goods", "changed"],
  takeBack: ["goods"],
  saveOnly: [],
};
function wrongWords(step: StockStep, was: StockBook, now: StockBook, parts: StockPart[]) {
  const backOf = (b: StockBook) => total(b.lines, (l) => l.back);
  const again = step.kind === "raise" ? backOf(was) - backOf(now) : 0;
  const marked = parts.filter((p) => p.marked && p.why === "goods");
  if (again && total(marked, (p) => p.pieces) !== again) return parts;
  return parts.filter((p) => {
    const paper = p.why === "goods" && p.returnId != null;
    if (!reasons[step.kind].includes(p.why)) return true;
    if ((p.why === "counted") !== (p.countAt != null)) return true;
    if ((p.why === "onReturn" || paper) !== (p.returnId != null)) return true;
    if (p.why === "onReturn" && !was.returns.some((r) => r.id === p.returnId)) return true;
    if (paper || (!p.out && !p.stock)) return p.marked;
    if (p.why !== "goods" || step.kind === "undoReturns") return !p.marked;
    if (step.kind === "raise") return p.marked && !again;
    if (step.kind !== "cut") return p.marked;
    const saleId = was.lines.find((l) => l.id === step.lineId)?.saleId;
    const delivered = was.sales.some((x) => x.id === saleId && x.delivered);
    return p.marked !== (!step.answer && delivered);
  });
}

const total = (xs: any[], f: (x: any) => number) => xs.reduce((t, x) => t + f(x), 0);
const found = (xs: any[]) =>
  xs.map((f) => [f.pieces ?? f.n, String(f.look ?? f.h ?? null)]).filter(([n]) => n);

function figuresOfModel(d: any) {
  const live = Object.values<any>(d.rets).filter((r) => !r.off);
  return {
    stock: d.S,
    lines: Object.entries<any>(d.l).map(([id, x]) => [
      id,
      { out: x.N, back: x.b, saidBack: x.s, kept: x.kept, returned: x.R },
      { missed: x.m, missedBefore: x.m0, ended: x.e },
    ]),
    returnsWithoutLine: Object.entries(d.U),
    alreadyBack: live.map((r) => [String(r.id), !!r.counted, r.claims.filter(([, n]) => n)]),
    took: live.map((r) => [r.took, r.onTruck]),
    found: found(d.F),
    usedFound: Object.entries<any>(d.cnt).map(([s, f]) => [s, found(f)]),
    lookMisses: d.u,
  };
}

function figuresOf(stock: number, book: StockBook) {
  const free = (r: StockBook["returns"][number]) =>
    r.pieces - total(r.alreadyBack, (c) => c.pieces);
  return {
    stock,
    lines: book.lines.map((l) => [
      l.id,
      {
        out: l.out,
        back: l.back,
        saidBack: l.saidBack,
        kept: l.kept,
        returned: total(
          book.returns,
          (r) =>
            total(r.alreadyBack, (c) => (c.lineId === l.id ? c.pieces : 0)) +
            (r.lineId === l.id ? free(r) : 0),
        ),
      },
      { missed: l.missed, missedBefore: l.missedBefore, ended: l.ended },
    ]),
    returnsWithoutLine: book.sales.map((s) => [
      s.id,
      total(book.returns, (r) => (r.lineId == null && r.saleId === s.id ? free(r) : 0)),
    ]),
    alreadyBack: book.returns.map((r) => [
      r.id,
      r.counted,
      r.alreadyBack.map((c) => [c.lineId, c.pieces]).filter(([, n]) => n),
    ]),
    took: book.returns.map((r) => [
      r.took.map((t) => [t.lineId, t.pieces, ...(t.said ? [true] : [])]),
      r.onTruck,
    ]),
    found: found(book.found),
    usedFound: book.sales.map((s) => [s.id, found(s.usedFound)]),
    lookMisses: book.lookMisses,
  };
}

/** Fails with the whole story when a figure differs. */
function same(ours: unknown, model: unknown, steps: unknown[]) {
  if (JSON.stringify(ours) === JSON.stringify(model)) return;
  expect({ steps, figures: ours }).toEqual({ steps, figures: model });
}

let compared = 0;
const modelApply = Design.prototype.apply;
const modelCap = Design.prototype.cap;

beforeAll(() => {
  // The model copies itself to try every answer; `ours` is plain data, so it is copied along.
  Design.prototype.apply = function (e: any, w: any, p: any) {
    const was = this.ours ?? { book: emptyBook(), stock: 0, pending: 0, at: 0, steps: [] };
    const ours = { ...was, at: was.at + 1, steps: [...was.steps, p ? { ...e, p } : e] };
    this.ours = ours;
    const book = withPapers(was.book, w);
    const given = JSON.stringify(book);
    const before = this.S;
    modelApply.call(this, e, w, p);
    if (["count", "look"].includes(e.k)) {
      const difference = e.typed - was.stock;
      const look = e.h == null ? null : String(e.h);
      ours.book = countLineStock(book, { difference, at: ours.at, look });
      if (e.k === "count") ours.stock += difference;
      else ours.pending = difference;
    } else if (e.k === "book") {
      ours.stock += ours.pending;
      ours.pending = 0;
    } else if (e.k === "adjust") {
      ours.stock += e.a;
    } else {
      const step = stepOf(e, p, ours.at);
      const moved = moveLineStock(book, [step]);
      same(wrongWords(step, book, moved.book, moved.parts), [], ours.steps);
      ours.book = moved.book;
      ours.stock += total(moved.parts, (x) => x.stock);
      same(
        total(moved.parts, (x) => x.stock),
        this.S - before,
        ours.steps,
      );
      for (const l of moved.book.lines) {
        const out = book.lines.find((x) => x.id === l.id)?.out ?? 0;
        const parts = moved.parts.filter((x) => x.lineId === l.id);
        same(
          total(parts, (x) => x.out),
          l.out - out,
          ours.steps,
        );
      }
    }
    same(JSON.stringify(book), given, ours.steps);
    same(figuresOf(ours.stock, ours.book), figuresOfModel(this), ours.steps);
    compared++;
  };
  Design.prototype.cap = function (w: any, sale: number) {
    const cap = modelCap.call(this, w, sale);
    same(returnablePieces(withPapers(this.ours.book, w), String(sale)), cap, this.ours.steps);
    return cap;
  };
});

afterAll(() => {
  Design.prototype.apply = modelApply;
  Design.prototype.cap = modelCap;
});

describe("moveLineStock against the ruled model", () => {
  it.each<[string, any[], number, number]>(stories)("%s", (name, events, before, out) => {
    const w = new World();
    for (const e of events) expect(w.apply({ ...e })).toBe(true);
    expect([0 - w.m.S, 0 - w.d.S, w.refused]).toEqual([before, out, null]);
    expect(0 - w.d.ours.stock).toBe(out);
    if (!/not answered/.test(name)) expect(0 - w.truth.S).toBe(out);
    // The same save once more moves nothing.
    const again = withPapers(w.d.ours.book, w);
    for (const s of again.sales) {
      expect(moveLineStock(again, [{ kind: "saveOnly", saleId: s.id }]).parts).toEqual([]);
    }
  });

  // How often each way ends wrong when nobody touches the line before Save, and with every line
  // answered. They are the panel's own figures, so they prove that the model here is the ruled one.
  it.each([
    ["one", 756, 229],
    ["lines", 807, 215],
    ["sales", 1163, 541],
    ["months", 1153, 322],
    ["counts", 646, 226],
    ["year", 780, 251],
    ["session", 732, 208],
    ["typed", 588, 174],
    ["open", 514, 88],
    ["all", 419, 78],
  ])("2,000 random chains, kind %s: no figure differs", (kind, before, rule) => {
    expect(kinds).toHaveLength(10);
    const from = compared;
    const wrong = { before: 0, rule: 0, answered: 0, refused: 0 };
    chains(kind, 2000, 11, (w: any, answered: any) => {
      if (w.end(w.m) !== w.right()) wrong.before++;
      if (w.end(w.d) !== w.right()) wrong.rule++;
      if (answered.end(answered.d) !== answered.right()) wrong.answered++;
      if (w.refused) wrong.refused++;
    });
    expect(wrong).toEqual({ before, rule, answered: 0, refused: 0 });
    expect(compared - from).toBeGreaterThan(4000);
  });
});

/** A save of one step. */
const one = (book: StockBook, step: StockStep) => moveLineStock(book, [step]);
let at = 0;
const sold = (book: StockBook, saleId: string, lineId: string, pieces: number) => {
  const next = one(book, { kind: "newLine", saleId, lineId, pieces, at: ++at }).book;
  return bill(next, lineId, pieces, pieces);
};
const bill = (book: StockBook, lineId: string, billed: number, delivered?: number): StockBook => ({
  ...book,
  lines: book.lines.map((l) =>
    l.id === lineId ? { ...l, billed, delivered: delivered ?? l.delivered } : l,
  ),
  sales: book.sales.map((s) => ({ ...s, delivered: true })),
});
const back = (id: string, saleId: string, lineId: string, pieces: number): StockStep => ({
  kind: "return",
  paper: {
    ...{ id, saleId, lineId, pieces, restock: true, at: ++at },
    ...{ counted: false, alreadyBack: [], took: [], onTruck: 0 },
  },
});
const stock = (parts: StockPart[]) => total(parts, (p) => p.stock);

describe("the figures of the sentence before Save", () => {
  it("10 cut to 7: 3 go back to stock, a row today doesn't write", () => {
    const { parts } = one(sold(emptyBook(), "1", "A", 10), {
      kind: "cut",
      lineId: "A",
      pieces: 3,
    });
    expect(parts).toEqual([
      { why: "goods", pieces: 3, lineId: "A", out: -3, stock: 3, marked: true },
    ]);
  });

  it("the same 3 returned: they are already back, the return's row and one that takes them out", () => {
    const cut = one(sold(emptyBook(), "1", "A", 10), {
      kind: "cut",
      lineId: "A",
      pieces: 3,
    });
    const { parts, book } = one(bill(cut.book, "A", 7), back("r", "1", "A", 3));
    expect(parts).toEqual([
      { why: "goods", pieces: 3, lineId: "A", out: 0, stock: 3, marked: false, returnId: "r" },
      { why: "alreadyBack", pieces: 3, lineId: "A", out: 3, stock: -3, marked: true },
    ]);
    expect(book.returns[0].alreadyBack).toEqual([{ lineId: "A", pieces: 3 }]);
  });

  it("3 came back on order 2, then order 1 is cut by 3: the return is named, nothing moves", () => {
    const two = sold(sold(emptyBook(), "1", "A", 10), "2", "B", 10);
    const { book } = one(two, back("r", "2", "B", 3));
    const { parts } = one(book, { kind: "cut", lineId: "A", pieces: 3 });
    expect(parts).toEqual([
      { why: "onReturn", pieces: 3, lineId: "A", out: 0, stock: 0, marked: false, returnId: "r" },
    ]);
  });

  it("a count found 2, then 10 cut to 7: 2 are counted already, 1 goes back", () => {
    const counted = countLineStock(sold(emptyBook(), "1", "A", 10), {
      difference: 2,
      at: 500,
      look: null,
    });
    const { parts } = one(counted, { kind: "cut", lineId: "A", pieces: 3 });
    expect(parts).toEqual([
      { why: "counted", pieces: 2, lineId: "A", out: -2, stock: 0, marked: true, countAt: 500 },
      { why: "goods", pieces: 1, lineId: "A", out: -1, stock: 1, marked: true },
    ]);
  });

  it.each([0, 1, 2, 3])(
    "Change to %i moves exactly that many, at a cut, a raise, a return",
    (x) => {
      const book = sold(emptyBook(), "1", "A", 10);
      const cut = (pieces: number, change: "all" | "stay"): StockStep => ({
        kind: "cut",
        lineId: "A",
        pieces,
        change,
      });
      const first = one(book, cut(x, "all"));
      const two = one(bill(first.book, "A", 10 - x), cut(3 - x, "stay"));
      expect(stock([...first.parts, ...two.parts])).toBe(x);

      const seven = bill(two.book, "A", 7);
      const up = { kind: "raise", lineId: "A" } as const;
      const three = one(seven, { ...up, pieces: x, change: "all" });
      const four = one(bill(three.book, "A", 7 + x), {
        ...up,
        pieces: 3 - x,
        change: "stay",
      });
      expect(stock([...three.parts, ...four.parts])).toBe(0 - x);

      const five = one(seven, { ...back("x", "1", "A", x), change: "all" } as StockStep);
      const six = one(five.book, {
        ...back("y", "1", "A", 3 - x),
        change: "stay",
      } as StockStep);
      expect(stock([...five.parts, ...six.parts])).toBe(x);
    },
  );

  it("weighed goods: no noise becomes a row", () => {
    let book = sold(emptyBook(), "1", "A", 0.3);
    const parts: StockPart[] = [];
    for (const left of [0.2, 0.1, 0]) {
      const moved = one(book, { kind: "cut", lineId: "A", pieces: 0.1 });
      book = bill(moved.book, "A", left);
      parts.push(...moved.parts);
    }
    expect(parts.map((p) => p.stock)).toEqual([0.1, 0.1, 0.1]);
    expect(book.lines[0]).toMatchObject({ out: 0, back: 0.3 });
    expect(one(book, { kind: "takeBack", saleId: "1" }).parts).toEqual([]);
  });

  it("Customer has them: never more with the customer than was delivered", () => {
    const book = bill(sold(emptyBook(), "1", "A", 9), "A", 7, 10);
    book.lines[0].back = 3;
    const { parts, book: after } = one(book, { kind: "customerHas", lineId: "A" });
    expect(stock(parts)).toBe(-1);
    expect(after.lines[0]).toMatchObject({ out: 10, back: 0, kept: 1 });
  });

  it("a line that isn't in the book is a mistake of the caller, not a move", () => {
    const step: StockStep = { kind: "cut", lineId: "gone", pieces: 1 };
    expect(() => one(emptyBook(), step)).toThrow("gone is not in the book");
  });

  it("every reason and mark, by hand", () => {
    const of = (book: StockBook, step: StockStep) =>
      one(book, step).parts.map((p) => [p.why, p.out, p.stock, p.marked]);
    const ten = sold(emptyBook(), "1", "A", 10);
    const three = { lineId: "A", pieces: 3 };
    const less = { kind: "cut", ...three } as const;
    const more = { kind: "raise", ...three } as const;
    const off = one(ten, less).book;
    expect(of(off, more)).toEqual([["goods", 3, -3, true]]); // the earlier cut goes out again
    expect(of(off, { ...more, change: "stay" })).toEqual([["changed", 3, 0, true]]);
    expect(of(off, { kind: "customerHas", lineId: "A" })).toEqual([["kept", 3, -3, true]]);
    expect(of(off, { kind: "neverLeft", lineId: "A" })).toEqual([["alreadyBack", 0, 0, false]]);
    const missed = countLineStock(off, { difference: -3, at: 9, look: null });
    expect(of(missed, more)).toEqual([["stillOut", 3, 0, true]]);
    const returned = one(off, back("r", "1", "A", 3)).book;
    expect(of(returned, { kind: "undoReturns", ids: ["r"] })).toEqual([
      ["goods", 0, -3, false],
      ["goods", -3, 3, true],
    ]);
    expect(of(ten, { ...less, change: "stay" })).toEqual([["changed", 0, 0, false]]);
    expect(of(ten, { ...less, answer: "back" })).toEqual([["goods", -3, 3, false]]);
    expect(of(ten, { ...less, answer: "kept" })).toEqual([["kept", 0, 0, false]]);
    const keeps = one(ten, { ...less, answer: "kept" }).book;
    expect(of(keeps, more)).toEqual([["billedAgain", 0, 0, false]]);
    expect(of(ten, more)).toEqual([["goods", 3, -3, false]]);
    expect(of(ten, { kind: "takeBack", saleId: "1" })).toEqual([["goods", -10, 10, false]]);
  });
});

describe("what the model doesn't play: several steps in a save, returns without a line, tenths", () => {
  const cut = (lineId: string, pieces: number): StockStep => ({ kind: "cut", lineId, pieces });
  const raise = (lineId: string, pieces: number): StockStep => ({ kind: "raise", lineId, pieces });
  const returned = (id: string, pieces: number, more: object = {}): StockStep => ({
    kind: "return",
    paper: { ...(back(id, "none", "A", pieces) as any).paper, lineId: null, ...more },
  });
  const undo = (id: string, change?: number): StockStep => ({
    kind: "undoReturns",
    ids: [id],
    change,
  });
  const round = (n: number) => Math.round(n * 1000) / 1000 + 0;
  /** Plays saves; a number is a count with that difference. Everything billed is out at the start. */
  function play(start: StockBook, saves: (StockStep[] | number)[]) {
    let book = start;
    let now = 0 - total(book.lines, (l) => l.out);
    for (const save of saves) {
      if (typeof save === "number") {
        book = countLineStock(book, { difference: save, at: ++at, look: null });
        now += save;
      } else {
        const moved = moveLineStock(book, save);
        book = moved.book;
        now += stock(moved.parts);
      }
    }
    return round(now);
  }
  const two = (a: number, b: number) => sold(sold(emptyBook(), "1", "A", a), "1", "B", b);

  it.each([
    ["A", "B"],
    ["B", "A"],
  ])(
    "both lines cut to 7, a count misses the 6, one save puts both back, %s first: 20 out",
    (x, y) => {
      const saves = [[cut("A", 3)], [cut("B", 3)], -6, [raise(x, 3), raise(y, 3)]];
      expect(play(two(10, 10), saves)).toBe(-20);
    },
  );

  it("A back to 10 and B from 5 to 4 in one save: 14 out in both orders", () => {
    const before = [[cut("A", 3)], -3];
    expect(play(two(10, 5), [...before, [raise("A", 3), cut("B", 1)]])).toBe(-14);
    expect(play(two(10, 5), [...before, [cut("B", 1), raise("A", 3)]])).toBe(-14);
  });

  it.each(["2", "none"])("a return on sale %s, without a line of the product", (saleId) => {
    const base = sold(emptyBook(), "1", "A", 10);
    const book =
      saleId === "2" ? { ...base, sales: [...base.sales, { ...base.sales[0], id: "2" }] } : base;
    const paper = returned("r", 3, { saleId });
    expect(play(book, [[paper]])).toBe(-7);
    expect(play(book, [[paper], [undo("r")]])).toBe(-10);
    expect(play(book, [[paper], [undo("r", 1)]])).toBe(-8);
    expect(play(book, [[{ ...paper, change: "stay" } as StockStep]])).toBe(-10);
    expect(one(book, { kind: "undoReturns", ids: [] }).parts).toEqual([]);
  });

  it("an undo with Change books on the return's own line once no other line needs it", () => {
    const three = one(two(10, 10), back("r", "1", "B", 3)).book;
    const named = one(three, cut("A", 3)).book;
    expect(named.returns[0].alreadyBack).toEqual([{ lineId: "A", pieces: 3 }]);
    const { parts } = one(one(named, raise("A", 3)).book, undo("r", 0));
    expect(parts.filter((x) => x.why === "changed").map((x) => x.lineId)).toEqual(["B"]);
    expect(stock(parts)).toBe(0);
  });

  it("an undo with Change 0 beside 2 more on a line: only the 2 go out", () => {
    const start = one(two(10, 10), returned("r", 3)).book;
    expect(stock(moveLineStock(start, [raise("A", 2), undo("r", 0)]).parts)).toBe(-2);
  });

  it("the line was made new after its return: undo and line off don't throw", () => {
    const off = bill(one(sold(emptyBook(), "1", "A", 10), cut("A", 3)).book, "A", 7);
    const { book } = one(off, back("r", "1", "A", 3)); // 7 out
    const anew = { ...book, lines: book.lines.map((l) => ({ ...l, id: "new" })) };
    expect(stock(one(anew, undo("r")).parts)).toBe(0);
    expect(stock(one(anew, cut("new", 7)).parts)).toBe(7);
  });

  it("144 loaded, 100 left there, a count adds the 44, their return with Change 0: 100 out", () => {
    const van = bill(sold(emptyBook(), "1", "A", 144), "A", 100, 100);
    for (const lineId of ["A", null]) {
      const paper = returned("r", 44, { saleId: "1", lineId });
      expect(play(van, [44, [{ ...paper, change: "stay" } as StockStep]])).toBe(-100);
      expect(play(van, [[paper]])).toBe(-100);
      for (const x of [0, 10, 44]) {
        const some = { ...returned("x", x, { saleId: "1", lineId }), change: "all" } as StockStep;
        const rest = { ...returned("y", 44 - x, { saleId: "1", lineId }), change: "stay" };
        expect(play(van, [[some, rest as StockStep]])).toBe(x - 144);
      }
    }
  });

  // Ruled 2026-12-29: what a count finds is first what was left on the truck.
  it.each<[string, (StockStep[] | number)[], number]>([
    ["a count finds the 44, line off", [44, [cut("A", 100)]], 0],
    ["a count finds 20, line off: 24 are still on the truck", [20, [cut("A", 100)]], 24],
    ["a count finds 60, line off", [60, [cut("A", 100)]], 0],
    ["a count finds the 44, 100 cut to 60", [44, [cut("A", 40)]], 60],
    [
      "a count finds the 44, line off, 48 added",
      [44, [cut("A", 100)], [{ kind: "newLine", saleId: "1", lineId: "B", pieces: 48, at: 1 }]],
      48,
    ],
    [
      "a count finds the 44, line off, put back to 100",
      [44, [cut("A", 100)], [raise("A", 100)]],
      100,
    ],
    [
      "no count, line off, the truck's return",
      [[cut("A", 100)], [returned("r", 44, { saleId: "1", lineId: "A" })]],
      0,
    ],
  ])("144 loaded, 100 left there, %s", (_name, saves, out) => {
    const van = bill(sold(emptyBook(), "1", "A", 144), "A", 100, 100);
    expect(0 - play(van, saves)).toBe(out);
  });

  it("3 of A came back, then one save with A 10 to 7 and B 10 to 13: 20 out, as in two saves", () => {
    const start = one(two(10, 10), back("r", "1", "A", 3)).book; // 17 out
    const [a, b] = [cut("A", 3), raise("B", 3)];
    for (const save of [
      [a, b],
      [b, a],
    ])
      expect(stock(moveLineStock(start, save).parts)).toBe(-3);
    const first = one(start, a);
    const second = one(first.book, b);
    expect(stock([...first.parts, ...second.parts])).toBe(-3);
  });

  it("in tenths, 34,220 stories: some off, some returned, the rest returned: all is back", () => {
    const wrong: number[][] = [];
    let stories = 0;
    for (let q = 2; q <= 60; q++) {
      const start = sold(emptyBook(), "1", "A", q / 10);
      for (let c = 1; c < q; c++)
        for (let r = 1; r < q - c; r++) {
          const off = { ...cut("A", c / 10), answer: "back" } as StockStep;
          const papers = [back("r", "1", "A", r / 10), back("t", "1", "A", (q - c - r) / 10)];
          const saves = [[off], ...papers.map((x) => [x])];
          if (play(start, saves) !== 0) wrong.push([q, c, r]);
          stories++;
        }
    }
    expect([stories, wrong.slice(0, 3)]).toEqual([34220, []]);
  });

  /** The same dice in every run. */
  const dice = (seed: number) => (n: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor((seed / 2 ** 32) * n);
  };

  // The plain sum: everything sold is out, less what was cut. A return without a line is the same
  // goods as far as it can be, so the larger of the two came back; it is undone before the next edit,
  // because after that nobody can tell which goods a cut means.
  it.each([1, 0.1])("1,000 chains of saves with up to 3 steps, in units of %d", (unit) => {
    const roll = dice(7);
    const seen = { several: 0, undone: 0 };
    for (let chain = 0; chain < 1000; chain++) {
      const ids = ["A", "B", "C"].slice(0, 1 + roll(3));
      const sale = Object.fromEntries(ids.map((id) => [id, 1 + roll(9)]));
      const all = total(Object.values(sale), (x) => x);
      const billed = { ...sale };
      const story: StockStep[][] = [];
      let start = emptyBook();
      for (const id of ids) start = sold(start, "1", id, sale[id] * unit);
      const check = (came: number) =>
        same(play(start, story), round((came - all) * unit), [sale, ...story]);
      for (let n = 0; n < 2 + roll(5); n++) {
        const save: StockStep[] = [];
        for (const id of ids) {
          const by = roll(sale[id] + 1) - billed[id];
          if (by) save.push((by < 0 ? cut : raise)(id, Math.abs(by) * unit));
          billed[id] += by;
        }
        if (save.length > 1) seen.several++;
        story.push(roll(2) ? save : save.reverse());
        const cuts = all - total(ids, (id) => billed[id]);
        check(cuts);
        if (roll(3)) continue;
        const pieces = 1 + roll(4);
        story.push([returned(`r${n}`, pieces * unit)]);
        check(Math.max(cuts, pieces));
        story.push([undo(`r${n}`)]);
        check(cuts);
        seen.undone++;
      }
    }
    expect(Math.min(seen.several, seen.undone)).toBeGreaterThan(750);
  });

  it("one save: back to 10 and 8 returned, whichever comes first: 2 out", () => {
    const off = one(sold(emptyBook(), "1", "A", 10), {
      ...cut("A", 3),
      answer: "back",
    } as StockStep);
    const save = [raise("A", 3), back("r", "1", "A", 8)];
    for (const steps of [save, [...save].reverse()])
      expect(stock(moveLineStock(bill(off.book, "A", 7, 7), steps).parts)).toBe(5); // 7 were out
  });

  it.each([0, 1, 3])("3 broken returned with Change %i: that many leave stock", (x) => {
    const some = returned("x", x, { saleId: "1", lineId: "A", restock: false });
    const rest = returned("y", 3 - x, { saleId: "1", lineId: "A", restock: false });
    const save = [
      { ...some, change: "all" },
      { ...rest, change: "stay" },
    ] as StockStep[];
    expect(play(sold(emptyBook(), "1", "A", 10), [save])).toBe(-10 - x);
  });

  const ten = () => sold(emptyBook(), "1", "A", 10);
  const press = (step: StockStep, change?: "all" | "stay") => ({ ...step, change }) as StockStep;
  const broken = () => returned("r", 3, { saleId: "1", lineId: "A", restock: false });
  const three = () => returned("r", 3, { saleId: "1", lineId: "A" });
  const offTo2 = () => {
    const off = one(ten(), { ...cut("A", 8), answer: "back" } as StockStep).book;
    return bill(off, "A", 2, 2);
  };

  // An undo takes back all that its return moved, "Change" included. Pieces out: the story with the
  // return in it, then undone.
  it.each<[string, StockBook, (StockStep[] | number)[], number, number]>([
    ["3 found, those 3 with Change 0", ten(), [3, [press(three(), "stay")]], 7, 7],
    [
      "the same without a line",
      ten(),
      [3, [press(returned("r", 3, { saleId: "1" }), "stay")]],
      7,
      7,
    ],
    ["3 found, those 3 broken with Change 3", ten(), [3, [press(broken(), "all")]], 10, 7],
    ["3 broken with Change 3, no count", ten(), [[press(broken(), "all")]], 13, 10],
    ["with Change 0, a count fits", ten(), [3, [press(three(), "stay")], 0], 7, 7],
    ["broken with Change 3, a count fits: gone", ten(), [3, [press(broken(), "all")], 0], 10, 10],
    ["8 off, Back on the shelf, 5 of them returned", offTo2(), [[back("r", "1", "A", 5)]], 2, 2],
  ])("%s, then undone", (_name, book, story, before, after) => {
    expect(play(book, story)).toBe(0 - before);
    expect(play(book, [...story, [undo("r")]])).toBe(0 - after);
    // The same paper once more ends as the first time.
    const last = story.findLast((x) => Array.isArray(x)) as StockStep[];
    if (story.at(-1) === last) expect(play(book, [...story, [undo("r")], last])).toBe(0 - before);
  });

  it("a return undone at once leaves every line as it was, whatever was pressed", () => {
    const roll = dice(5);
    const figures = (b: StockBook) =>
      b.lines.map((l) => [l.id, l.out, l.back, l.saidBack, l.kept].map((x) => x || 0));
    const seen = { none: 0, stay: 0, all: 0, broken: 0 };
    for (let chain = 0; chain < 3000; chain++) {
      const ids = ["A", "B"].slice(0, 1 + roll(2));
      let book = emptyBook();
      for (const id of ids) book = sold(book, "1", id, 1 + roll(8));
      const story: unknown[] = [book.lines.map((l) => l.billed)];
      const paper = (id: string, change?: "all" | "stay") => {
        const more = { saleId: "1", lineId: [...ids, null][roll(ids.length + 1)] };
        return press(returned(id, 1 + roll(6), { ...more, restock: !!roll(3) }), change);
      };
      for (let n = roll(6); n > 0; n--) {
        const l = book.lines[roll(ids.length)];
        const by = roll(8) - l.billed;
        const answer = [undefined, undefined, "kept", "back"][roll(4)];
        const step = by > 0 ? raise(l.id, by) : ({ ...cut(l.id, 0 - by), answer } as StockStep);
        const count = { difference: roll(9) - 4, at: ++at, look: null };
        const next = [step, step, paper(`p${n}`), count][roll(4)];
        story.push(next);
        if (next === count) book = countLineStock(book, count);
        else book = one(book, next as StockStep).book;
        if (next === step && by < 0 && answer === "back")
          book = bill(book, l.id, l.billed + by, l.delivered + by);
        if (next === step && by > 0)
          book = bill(book, l.id, l.billed + by, Math.max(l.delivered, l.billed + by));
      }
      const change = ([undefined, "stay", "all"] as const)[roll(3)];
      const step = paper("r", change) as Extract<StockStep, { kind: "return" }>;
      if (step.paper.pieces > returnablePieces(book, "1")) continue;
      seen[change ?? "none"]++;
      if (!step.paper.restock) seen.broken++;
      const moved = one(book, step);
      const undone = one(moved.book, undo("r"));
      const both = round(stock(moved.parts) + stock(undone.parts));
      same([both, figures(undone.book)], [0, figures(book)], [...story, step]);
    }
    expect(Math.min(...Object.values(seen))).toBeGreaterThan(400);
  });

  it.each([
    ["r10", "r2"],
    ["r2", "r10"],
  ])("two returns undone in one save, %s the older: the newest first, 4 out", (older, newer) => {
    const first = returned(older, 1, { saleId: "1", lineId: "A", restock: false });
    const second = returned(newer, 1, { saleId: "1", lineId: "A" });
    const story = [[first], [cut("A", 1)], [second], 0];
    const both = (ids: string[]): StockStep => ({ kind: "undoReturns", ids });
    for (const save of [
      [undo(older), undo(newer)],
      [undo(newer), undo(older)],
      [both([older, newer])],
      [both([newer, older])],
    ])
      expect(play(two(2, 2), [...story, save])).toBe(-4);
    expect(play(two(2, 2), [...story, [undo(newer)], [undo(older)]])).toBe(-4);
  });

  it.each([
    ["A", "B"],
    ["B", "A"],
  ])("both lines off, 1 kept on %s: it is the one still out", (kept, other) => {
    const start = two(kept === "A" ? 2 : 1, kept === "A" ? 1 : 2);
    const keeps = { ...cut(kept, 1), answer: "kept" } as StockStep;
    const before = [[keeps], [returned("r", 2, { saleId: "1" })]];
    for (const save of [
      [cut(kept, 1), cut(other, 1)],
      [cut(other, 1), cut(kept, 1)],
    ])
      expect(play(start, [...before, save])).toBe(-1);
  });

  it.each([
    ["no count", []],
    ["a count that fits", [0]],
  ])("144 loaded, 100 left there, cut to 60, %s, the 44 returned and undone: 104", (_, count) => {
    const van = bill(sold(emptyBook(), "1", "A", 144), "A", 100, 100);
    for (const lineId of ["A", null]) {
      const story = [[cut("A", 40)], ...count, [returned("r", 44, { saleId: "1", lineId })]];
      expect(play(van, story)).toBe(-60);
      expect(play(van, [...story, [undo("r")]])).toBe(-104);
    }
  });

  it("the order of the steps in a save never changes stock, whatever the save holds", () => {
    const roll = dice(21);
    const seen = { saves: 0, returns: 0, undos: 0, kept: 0 };
    const answers = [undefined, undefined, "kept", "back"] as const;
    for (let chain = 0; chain < 3000; chain++) {
      let book = emptyBook();
      for (const id of ["A", "B", "C"]) book = sold(book, "1", id, 1 + roll(6));
      const story: unknown[] = [book.lines.map((l) => l.billed)];
      for (let n = 0; n < 4; n++) {
        if (!roll(5)) {
          const count = { difference: roll(7) - 3, at: ++at, look: null };
          story.push(count);
          book = countLineStock(book, count);
          continue;
        }
        const save = book.lines.flatMap((l) => {
          const by = roll(3) ? roll(7) - l.billed : 0;
          if (!by) return [];
          return by > 0 ? [raise(l.id, by)] : [{ ...cut(l.id, 0 - by), answer: answers[roll(4)] }];
        }) as StockStep[];
        for (let i = roll(3); i > 0; i--) {
          const lineId = ["A", "B", "C", null][roll(4)];
          const saleId = lineId || roll(2) ? "1" : "none";
          const more = { saleId, lineId, restock: !!roll(4) };
          save.push(returned(`r${n}${i}`, 1 + roll(4), more));
          seen.returns++;
        }
        for (const r of book.returns.filter(() => !roll(3))) {
          save.push(undo(r.id));
          seen.undos++;
        }
        if (!roll(6)) {
          const lineId = `new${n}`;
          save.push({ kind: "newLine", saleId: "1", lineId, pieces: 1 + roll(3), at: ++at });
        }
        seen.kept += Number(book.lines.some((l) => l.kept) && save.length > 1);
        story.push(save);
        const moved = moveLineStock(book, save);
        for (let i = 0; i < 4; i++) {
          const mixed = save.map((x) => [roll(1000), x] as const).sort((x, y) => x[0] - y[0]);
          const steps = mixed.map(([, x]) => x);
          same(stock(moveLineStock(book, steps).parts), stock(moved.parts), [...story, steps]);
        }
        book = moved.book;
        seen.saves++;
      }
    }
    expect(Math.min(...Object.values(seen))).toBeGreaterThan(1500);
  });

  // Every line is cut, none of it came back, a count says so. One save puts back any part of it, in
  // any order, and cuts another line. Only that line's goods come back.
  it("2,000 saves after a count that missed the goods", () => {
    const roll = dice(11);
    for (let chain = 0; chain < 2000; chain++) {
      const ids = ["A", "B", "C"].slice(0, 1 + roll(3));
      const sale = Object.fromEntries([...ids, "Z"].map((id) => [id, 2 + roll(9)]));
      const off = Object.fromEntries(ids.map((id) => [id, 1 + roll(sale[id])]));
      let start = emptyBook();
      for (const id of Object.keys(sale)) start = sold(start, "1", id, sale[id]);
      const z = roll(sale.Z);
      const save = ids.map((id) => raise(id, roll(off[id] + 1)));
      save.splice(roll(save.length + 1), 0, cut("Z", z));
      const missed = 0 - total(ids, (id) => off[id]);
      const story = [...ids.map((id) => [cut(id, off[id])]), missed, save];
      same(play(start, story), z - total(Object.values(sale), (x) => x), [sale, ...story]);
    }
  });
});
