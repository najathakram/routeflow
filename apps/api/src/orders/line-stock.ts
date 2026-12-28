/**
 * W-3466: the one rule for which goods move when a sale, a return or a count changes. Every order
 * line knows its own stock, in pieces, so an edit never compares paper with paper.
 *
 * Plain figures in; moves and the figures of the sentence before Save out. No database, and nothing
 * calls it yet. A book is ONE product and ONE customer, oldest first everywhere.
 *
 * "Change" on that sentence is a number X: X pieces as a step with "all", the rest with "stay".
 */
export interface StockLine {
  id: string;
  saleId: string;
  /** The order's own figures before the step. Only the caller writes these two. */
  billed: number;
  delivered: number;
  /** `outPieces`: off the shelf for this line, before returns. */
  out: number;
  /** `backPieces`: put back by a cut nobody explained, not yet named by a return. */
  back: number;
  /** `saidBackPieces`: put back by an answer, not yet named by a return. */
  saidBack: number;
  /** `keptPieces`: off the bill, but the customer has them. */
  kept: number;
  /** No columns, read from the counts: pieces of `back` a count didn't find, and those it ended. */
  missed: number;
  missedBefore: number;
  ended: number;
}
/** Pieces a typed count found too many. */
export type FoundPieces = { pieces: number; at: number; look: string | null };
export interface StockSale {
  id: string;
  delivered: boolean;
  /** When its first goods left; the order's own day when it has no stock row. */
  firstOutAt: number;
  /** Found pieces its cuts have used ("already counted" rows). */
  usedFound: FoundPieces[];
}
/** A received return that still stands. */
export interface StockReturn {
  id: string;
  saleId: string;
  /** Null when it names no line, or one that is gone. */
  lineId: string | null;
  pieces: number;
  restock: boolean;
  at: number;
  /** A typed count came after it. */
  counted: boolean;
  /** `ReturnItem.alreadyBack`: other lines of the book that some of its pieces count for. */
  alreadyBack: { lineId: string; pieces: number }[];
}
export interface StockBook {
  lines: StockLine[];
  sales: StockSale[];
  returns: StockReturn[];
  /** Not used by a cut yet. */
  found: FoundPieces[];
  /** The last look at the shelf, and what it misses beyond the lines. */
  look: string | null;
  lookMisses: number;
}

/** "all": every piece of the step moves. "stay": none does. */
type Change = "all" | "stay";
type Pieces = { lineId: string; pieces: number; change?: Change };
export type StockStep =
  | { kind: "newLine"; saleId: string; lineId: string; pieces: number; at: number }
  | ({ kind: "raise" } & Pieces)
  /** "kept" = Not back on the shelf, "back" = Back on the shelf or Never left. */
  | ({ kind: "cut"; answer?: "kept" | "back" } & Pieces)
  | { kind: "neverLeft" | "customerHas"; lineId: string }
  | { kind: "return"; paper: StockReturn; change?: Change }
  /** `change`: pieces that leave the shelf by the undo; below 0 they come back. */
  | { kind: "undoReturns"; ids: string[]; change?: number }
  /** Cancel, void with the goods back, counter sale voided. */
  | { kind: "takeBack"; saleId: string }
  /** Nothing moves: delivered, or a delivered count written back. */
  | { kind: "saveOnly"; saleId: string };

/**
 * `out` changes the line, `stock` the stock figure. Only `out`: a SALE and an ADJUSTMENT row that
 * cancel out. Neither: no row, only words. `marked`: a row today's code doesn't write.
 */
export interface StockPart {
  why: "goods" | "alreadyBack" | "onReturn" | "counted" | "stillOut" | "kept";
  pieces: number;
  lineId: string | null;
  out: number;
  stock: number;
  marked: boolean;
  returnId?: string;
  /** When the count that found them was typed. */
  countAt?: number;
}

/** `held`: what counts of `kept` in this step, never more than is out beyond the bill after it. */
type Line = StockLine & { held: number };

const pos = (n: number) => Math.max(0, n);
const sum = <T>(xs: T[], of: (x: T) => number) => xs.reduce((t, x) => t + of(x), 0);
/** Pieces have three decimals; the noise of adding them must not become a row. */
const exact = <T>(value: T): T =>
  JSON.parse(JSON.stringify(value), (_key, v: unknown) =>
    typeof v === "number" ? Math.round(v * 1000) / 1000 : v,
  ) as T;

function known<T extends { id: string }>(all: T[], id: string): T {
  const one = all.find((x) => x.id === id);
  if (!one) throw new Error(`line stock: ${id} is not in the book`);
  return one;
}

/** Takes up to `max` pieces out of `from`, oldest first, and returns the ones it took. */
function takeFound(from: FoundPieces[], max: number, ok = (_: FoundPieces) => true) {
  return from.filter(ok).flatMap((f) => {
    const pieces = Math.min(max, f.pieces);
    f.pieces -= pieces;
    max -= pieces;
    return pieces ? [{ ...f, pieces }] : [];
  });
}

class LineStock {
  readonly parts: StockPart[] = [];
  readonly lines: Line[];

  constructor(
    readonly book: StockBook,
    step: StockStep,
  ) {
    this.lines = book.lines.map((l) => ({ ...l, held: 0 }));
    const held = this.lines.map((l) => {
      const cut = step.kind === "cut" && step.lineId === l.id ? step.pieces : 0;
      return Math.min(l.kept, pos(this.outNow(l) - l.billed + cut));
    });
    this.lines.forEach((l, i) => (l.held = held[i]));
  }

  apply(step: StockStep) {
    if (step.kind === "newLine") return this.newLine(step);
    if (step.kind === "return") return this.takeReturn(step.paper, step.change);
    if (step.kind === "undoReturns") return this.undoReturns(step.ids, step.change);
    if (step.kind === "saveOnly") return;
    if (step.kind === "takeBack") {
      for (const l of this.linesOf(step.saleId)) {
        this.move(l, -pos(this.outNow(l) - l.held), false);
        l.back = l.saidBack = 0;
      }
      return;
    }
    const l = known(this.lines, step.lineId);
    if (step.kind === "raise") this.raise(l, step.pieces, step.change);
    else if (step.kind === "cut") this.cut(l, step.pieces, step.answer, step.change);
    else if (step.kind === "neverLeft") this.neverLeft(l);
    else this.customerHas(l);
  }

  /** A save of the sale ends what a count said about it; what no raise used, the look still misses. */
  endCounts(saleId: string) {
    for (const l of this.linesOf(saleId)) {
      this.book.lookMisses += pos(l.missed - l.missedBefore);
      l.missed = l.missedBefore = l.ended = 0;
    }
  }

  private newLine({ saleId, lineId, pieces, at }: Extract<StockStep, { kind: "newLine" }>) {
    if (!this.book.sales.some((s) => s.id === saleId))
      this.book.sales.push({ id: saleId, delivered: false, firstOutAt: at, usedFound: [] });
    const stock = { billed: 0, delivered: 0, out: 0, back: 0, saidBack: 0, kept: 0, held: 0 };
    const l = { id: lineId, saleId, ...stock, missed: 0, missedBefore: 0, ended: 0 };
    this.lines.push(l);
    this.move(l, pieces, false);
  }

  private raise(l: Line, left: number, change?: Change) {
    const take = (max: number) => {
      const n = Math.min(left, max);
      left -= n;
      return n;
    };
    if (change === "stay") {
      this.keep(l, -take(l.held)); // billed after all
      return this.pair(l, left, "kept");
    }
    const cover = pos(Math.min(l.out, l.delivered) - l.billed);
    const again = take(l.back);
    l.back -= again;
    this.move(l, again, true);
    if (change === "all") return this.move(l, left, false);
    const missed = take(l.missed); // still with the customer
    l.missed -= missed;
    this.pair(l, missed, "stillOut");
    const kept = Math.min(l.held, cover, left);
    this.keep(l, -kept);
    // Not cut any more, so the return is of billed goods.
    const onReturn = this.release(l, Math.min(left, cover) - kept);
    this.say(l, take(cover) - kept - onReturn, "stillOut");
    for (const f of takeFound(known(this.book.sales, l.saleId).usedFound, left)) {
      left -= f.pieces;
      this.book.found.push(f); // on the shelf since the count
      this.pair(l, f.pieces, "counted", f.at);
    }
    l.saidBack -= Math.min(left, l.saidBack);
    this.move(l, left, false);
  }

  private cut(l: Line, pieces: number, answer?: "kept" | "back", change?: Change) {
    const sale = known(this.book.sales, l.saleId);
    if (answer === "kept") return this.keep(l, pieces);
    if (answer || !sale.delivered) {
      if (answer) l.saidBack += pieces;
      return this.move(l, -pieces, false);
    }
    let back = pieces;
    if (change !== "all") {
      const out = this.outNow(l);
      const truck = pos(out - l.held - l.billed);
      back = out - Math.min(out, l.billed - pieces + l.held + truck);
      for (const f of takeFound(this.book.found, back, (x) => x.at > sale.firstOutAt)) {
        back -= f.pieces;
        sale.usedFound.push(f);
        this.pair(l, -f.pieces, "counted", f.at);
      }
      back -= this.holdByReturns(l, back, change === "stay" ? -Infinity : sale.firstOutAt);
    }
    if (change === "stay") return this.keep(l, back);
    l.back += back;
    this.move(l, -back, true);
  }

  private neverLeft(l: Line) {
    const cut = pos(l.delivered - l.billed);
    const already = Math.min(cut, l.back);
    l.back -= already;
    this.say(l, already, "alreadyBack");
    const kept = Math.min(l.held, pos(this.outNow(l) - l.billed));
    this.keep(l, -l.held);
    this.move(l, -kept, false);
    const left = pos(cut - already - kept);
    this.release(l, left);
    const truck = Math.min(left, this.truck(l));
    this.move(l, -truck, false);
    l.saidBack += already + kept + truck;
  }

  private customerHas(l: Line) {
    this.keep(l, this.release(l, pos(l.delivered - l.billed)));
    // Never more with the customer than was delivered.
    const again = Math.min(l.back, pos(l.delivered - this.outNow(l)));
    this.keep(l, again);
    l.back = 0;
    this.move(l, again, true);
  }

  private takeReturn(r: StockReturn, change?: Change) {
    const sale = this.linesOf(r.saleId);
    const line = r.lineId == null ? null : known(this.lines, r.lineId);
    const own = line ? [line] : sale;
    const unnamed = this.unnamed(r.saleId);
    const out = line
      ? this.outNow(line)
      : pos(sum(sale, (l) => l.out - this.returned(l)) - unnamed);
    const truck = line
      ? pos(out - line.billed - line.held)
      : pos(sum(sale, (l) => this.truck(l)) - unnamed);
    let left = pos(r.pieces - truck);
    this.book.returns.push(r);
    this.bookReturn(r, 1);
    const claim = (field: "back" | "saidBack", lines: Line[]) => {
      for (const l of lines) {
        const n = Math.min(left, l[field]);
        l[field] -= n;
        left -= n;
        this.move(l, n, true, "alreadyBack");
        if (n) r.alreadyBack.push({ lineId: l.id, pieces: n });
      }
    };
    if (change === "all") return;
    const others = this.book.sales.filter((s) => s.id !== r.saleId).reverse();
    const rest = sale.filter((l) => !own.includes(l));
    claim("back", [...own, ...rest, ...others.flatMap((s) => this.linesOf(s.id))]);
    // More than is still out: the answer was wrong. Only where the return points.
    if (change || left > out) claim("saidBack", own);
    if (change) this.move(own[0], left, true, "alreadyBack");
  }

  private undoReturns(ids: string[], change?: number) {
    let named: string | null = null;
    for (const r of ids.map((id) => known(this.book.returns, id)).reverse()) {
      named ??= r.alreadyBack.at(-1)?.lineId ?? r.lineId ?? this.linesOf(r.saleId)[0].id;
      this.bookReturn(r, -1);
      for (const c of r.alreadyBack) {
        this.comesBack(r, [known(this.lines, c.lineId)], c.pieces, () => (c.pieces = 0));
      }
      const own = r.lineId == null ? this.linesOf(r.saleId) : [known(this.lines, r.lineId)];
      this.comesBack(r, own, r.pieces);
      this.book.returns = this.book.returns.filter((x) => x !== r);
    }
    if (change == null || !named) return;
    const l = known(this.lines, named);
    const n = sum(this.parts, (p) => p.stock) + change;
    l.back = pos(l.back - n);
    this.move(l, n, true);
  }

  /** Out beyond the bill without `n` pieces of the return, and not before: comes back. */
  private comesBack(r: StockReturn, lines: Line[], n: number, unclaim?: () => void) {
    const before = lines.map((l) => this.beyondBill(l));
    unclaim?.();
    r.pieces -= n;
    // The customer has the kept ones again, never more than are still out.
    for (const l of lines)
      l.held = Math.max(l.held, Math.min(l.kept, pos(this.outNow(l) - l.billed)));
    if (r.counted && !r.restock) return; // broken, and a count has seen the shelf since
    const back = lines.map((l, i) => pos(this.beyondBill(l) - before[i]));
    lines.forEach((l, i) => {
      l.back += back[i];
      this.move(l, -back[i], true);
    });
  }

  /** Returns of these goods that stand on another line or sale count for the cut line now. */
  private holdByReturns(l: Line, max: number, since: number) {
    let left = max;
    for (const r of [...this.book.returns].reverse()) {
      if (r.lineId === l.id || (r.lineId == null && r.saleId === l.saleId) || r.at < since)
        continue;
      const on = r.lineId == null ? null : known(this.lines, r.lineId);
      const open = on
        ? this.returned(on) - pos(on.out - on.held - on.billed)
        : this.unnamed(r.saleId) - sum(this.linesOf(r.saleId), (x) => this.truck(x));
      const n = Math.min(left, this.free(r), pos(open));
      if (n) r.alreadyBack.push({ lineId: l.id, pieces: n });
      this.say(l, n, "onReturn", r.id);
      left -= n;
    }
    return max - left;
  }

  /** These goods weren't this line's after all: the return stands on its own line again. */
  private release(l: Line, max: number) {
    let left = max;
    for (const r of [...this.book.returns].reverse()) {
      for (const c of r.alreadyBack.filter((x) => x.lineId === l.id)) {
        const n = Math.min(left, c.pieces);
        c.pieces -= n;
        left -= n;
        this.say(l, n, "onReturn", r.id);
      }
    }
    return max - left;
  }

  private linesOf = (saleId: string) => this.lines.filter((l) => l.saleId === saleId);
  /** Pieces of a return that count where it stands. */
  private free = (r: StockReturn) => r.pieces - sum(r.alreadyBack, (c) => c.pieces);
  private returned = (l: Line) =>
    sum(this.book.returns, (r) => {
      const claimed = r.alreadyBack.filter((c) => c.lineId === l.id);
      return sum(claimed, (c) => c.pieces) + (r.lineId === l.id ? this.free(r) : 0);
    });
  private unnamed = (saleId: string) =>
    sum(this.book.returns, (r) => (r.lineId == null && r.saleId === saleId ? this.free(r) : 0));
  /** Out beyond the bill and nobody said why. */
  private truck = (l: Line) => pos(l.out - this.returned(l) - l.billed - l.held);
  /** Still out. A return without a line counts as far as no other line explains it. */
  private outNow(l: Line) {
    const others = this.linesOf(l.saleId).filter((x) => x !== l);
    const unnamed = pos(this.unnamed(l.saleId) - sum(others, (x) => this.truck(x)));
    return pos(l.out - this.returned(l) - unnamed);
  }
  /** Out beyond the bill, less what never left the truck. */
  private beyondBill = (l: Line) =>
    pos(this.outNow(l) - l.billed - l.held - pos(l.out - Math.max(l.billed, l.delivered)));

  private keep(l: Line, n: number) {
    l.held += n;
    l.kept += n;
    this.say(l, Math.abs(n), "kept");
  }
  private move(l: Line, out: number, marked: boolean, why: StockPart["why"] = "goods") {
    l.out += out;
    this.parts.push({ why, pieces: Math.abs(out), lineId: l.id, out, stock: -out, marked });
  }
  private pair(l: Line, out: number, why: StockPart["why"], countAt?: number) {
    l.out += out;
    const pieces = Math.abs(out);
    this.parts.push({ why, pieces, lineId: l.id, out, stock: 0, marked: true, countAt });
  }
  private say(l: Line, pieces: number, why: StockPart["why"], returnId?: string) {
    this.parts.push({ why, pieces, lineId: l.id, out: 0, stock: 0, marked: false, returnId });
  }
  private bookReturn({ id: returnId, lineId, pieces, restock }: StockReturn, sign: 1 | -1) {
    const stock = restock ? sign * pieces : 0;
    this.parts.push({ why: "goods", pieces, lineId, out: 0, stock, marked: false, returnId });
  }
}

/** What moves, and the book after it. The book given stays as it was. */
export function moveLineStock(book: StockBook, step: StockStep) {
  const work = new LineStock(structuredClone(book), step);
  work.apply(structuredClone(step));
  if (step.kind === "return") work.endCounts(step.paper.saleId);
  else if ("saleId" in step) work.endCounts(step.saleId);
  else if ("lineId" in step) work.endCounts(known(work.lines, step.lineId).saleId);
  const lines = work.lines.map(({ held: _held, ...l }) => l);
  const found = work.book.found.filter((f) => f.pieces);
  return {
    book: exact({ ...work.book, lines, found }),
    parts: exact(work.parts).filter((p) => p.pieces),
  };
}

/**
 * Somebody typed the stock of the product; `difference` is that figure less the stock then. Counts
 * with the same `look` are one look: typed within an hour after the one before, or as its "Amend".
 */
export function countLineStock(
  given: StockBook,
  { difference, at, look }: { difference: number; at: number; look: string | null },
): StockBook {
  const book = structuredClone(given);
  const newest = [...book.lines].reverse();
  let missing = pos(-difference);
  let found = pos(difference);
  if (look == null || book.look !== look) {
    book.lookMisses = 0;
    for (const l of newest) {
      l.ended = 0;
      l.missedBefore = l.missed; // missed by an older look, not this one's to give back
    }
  } else {
    // Opposite differences of one look cancel out, as far as no save has used them.
    missing -= sum(
      takeFound(book.found, missing, (f) => f.look === look),
      (f) => f.pieces,
    );
    const seen = Math.min(found, book.lookMisses);
    book.lookMisses -= seen;
    found -= seen;
    for (const l of newest) {
      const n = Math.min(found, l.missed - l.missedBefore);
      l.missed -= n;
      l.ended += n;
      found -= n;
    }
  }
  book.look = look;
  book.found = [...book.found, { pieces: found, at, look }].filter((f) => f.pieces);
  for (const l of newest) {
    l.ended += l.back;
    const n = Math.min(missing, l.ended);
    l.ended -= n;
    l.missed += n;
    missing -= n;
    l.back = l.saidBack = 0;
  }
  book.lookMisses += missing;
  for (const r of book.returns) r.counted = true;
  return exact(book);
}

/** The most a return on this sale may still take: what ever left, less what came back on returns. */
export function returnablePieces(book: StockBook, saleId: string): number {
  const lines = book.lines.filter((l) => l.saleId === saleId);
  const rows = sum(lines, (l) => l.out + l.back);
  const papers = sum(lines, (l) => Math.max(l.billed, l.delivered));
  const returns = book.returns.filter((r) => r.saleId === saleId);
  return exact(Math.max(rows, papers) - sum(returns, (r) => r.pieces));
}
