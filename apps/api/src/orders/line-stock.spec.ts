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
      const moved = moveLineStock(book, stepOf(e, p, ours.at));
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
      expect(moveLineStock(again, { kind: "saveOnly", saleId: s.id }).parts).toEqual([]);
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

describe("the figures of the sentence before Save", () => {
  let at = 0;
  const sold = (book: StockBook, saleId: string, lineId: string, pieces: number) => {
    const next = moveLineStock(book, { kind: "newLine", saleId, lineId, pieces, at: ++at }).book;
    return bill(next, lineId, pieces, pieces);
  };
  const bill = (
    book: StockBook,
    lineId: string,
    billed: number,
    delivered?: number,
  ): StockBook => ({
    ...book,
    lines: book.lines.map((l) =>
      l.id === lineId ? { ...l, billed, delivered: delivered ?? l.delivered } : l,
    ),
    sales: book.sales.map((s) => ({ ...s, delivered: true })),
  });
  const back = (id: string, saleId: string, lineId: string, pieces: number): StockStep => ({
    kind: "return",
    paper: { id, saleId, lineId, pieces, restock: true, at: ++at, counted: false, alreadyBack: [] },
  });
  const stock = (parts: StockPart[]) => total(parts, (p) => p.stock);

  it("10 cut to 7: 3 go back to stock, a row today doesn't write", () => {
    const { parts } = moveLineStock(sold(emptyBook(), "1", "A", 10), {
      kind: "cut",
      lineId: "A",
      pieces: 3,
    });
    expect(parts).toEqual([
      { why: "goods", pieces: 3, lineId: "A", out: -3, stock: 3, marked: true },
    ]);
  });

  it("the same 3 returned: they are already back, the return's row and one that takes them out", () => {
    const cut = moveLineStock(sold(emptyBook(), "1", "A", 10), {
      kind: "cut",
      lineId: "A",
      pieces: 3,
    });
    const { parts, book } = moveLineStock(bill(cut.book, "A", 7), back("r", "1", "A", 3));
    expect(parts).toEqual([
      { why: "goods", pieces: 3, lineId: "A", out: 0, stock: 3, marked: false, returnId: "r" },
      { why: "alreadyBack", pieces: 3, lineId: "A", out: 3, stock: -3, marked: true },
    ]);
    expect(book.returns[0].alreadyBack).toEqual([{ lineId: "A", pieces: 3 }]);
  });

  it("3 came back on order 2, then order 1 is cut by 3: the return is named, nothing moves", () => {
    const two = sold(sold(emptyBook(), "1", "A", 10), "2", "B", 10);
    const { book } = moveLineStock(two, back("r", "2", "B", 3));
    const { parts } = moveLineStock(book, { kind: "cut", lineId: "A", pieces: 3 });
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
    const { parts } = moveLineStock(counted, { kind: "cut", lineId: "A", pieces: 3 });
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
      const one = moveLineStock(book, cut(x, "all"));
      const two = moveLineStock(bill(one.book, "A", 10 - x), cut(3 - x, "stay"));
      expect(stock([...one.parts, ...two.parts])).toBe(x);

      const seven = bill(two.book, "A", 7);
      const up = { kind: "raise", lineId: "A" } as const;
      const three = moveLineStock(seven, { ...up, pieces: x, change: "all" });
      const four = moveLineStock(bill(three.book, "A", 7 + x), {
        ...up,
        pieces: 3 - x,
        change: "stay",
      });
      expect(stock([...three.parts, ...four.parts])).toBe(0 - x);

      const five = moveLineStock(seven, { ...back("x", "1", "A", x), change: "all" } as StockStep);
      const six = moveLineStock(five.book, {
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
      const moved = moveLineStock(book, { kind: "cut", lineId: "A", pieces: 0.1 });
      book = bill(moved.book, "A", left);
      parts.push(...moved.parts);
    }
    expect(parts.map((p) => p.stock)).toEqual([0.1, 0.1, 0.1]);
    expect(book.lines[0]).toMatchObject({ out: 0, back: 0.3 });
    expect(moveLineStock(book, { kind: "takeBack", saleId: "1" }).parts).toEqual([]);
  });

  it("Customer has them: never more with the customer than was delivered", () => {
    const book = bill(sold(emptyBook(), "1", "A", 9), "A", 7, 10);
    book.lines[0].back = 3;
    const { parts, book: after } = moveLineStock(book, { kind: "customerHas", lineId: "A" });
    expect(stock(parts)).toBe(-1);
    expect(after.lines[0]).toMatchObject({ out: 10, back: 0, kept: 1 });
  });

  it("a line that isn't in the book is a mistake of the caller, not a move", () => {
    const step: StockStep = { kind: "cut", lineId: "gone", pieces: 1 };
    expect(() => moveLineStock(emptyBook(), step)).toThrow("gone is not in the book");
  });
});
