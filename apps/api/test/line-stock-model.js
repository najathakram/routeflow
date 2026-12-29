// W-3466: the ruled model of the stock rule. orders/line-stock.spec.ts plays it beside the real function and
// compares every figure. Class Design is the rule; Truth is what is right, found by following the goods; Master is the
// code before it; World holds the papers and gives the same steps to all three. Made-up figures: one product, one
// customer, pieces. Change it only when the rule itself is changed. Short names: N out, b back, s saidBack, K kept.
const pos = (n) => Math.max(0, n);
const sum = (a, f) => a.reduce((s, x) => s + f(x), 0);

// ------------------------------------------------------------------ truth
// lot: {t, n, sale, line (cut line), rline (line the return names), fig (in the stock figure), there (physically on the shelf), said}
//  C cut from the bill, back by paper | R returned, still billed | B returned AND cut (one lot of goods on two papers)
//  K customer keeps it, not billed | T on the truck | F found by a count, still billed | FB found by a count and cut
class Truth {
  constructor(literal = false) {
    this.S = 0;
    this.lots = [];
    this.seq = 0;
    this.status = {};
    this.literal = literal;
    this.log = [];
    this.left = {};
  }
  push(l) {
    if (l.n > 0)
      this.lots.push({ fig: true, there: true, at: this.seq + 1, ...l, seq: ++this.seq });
  }
  use(n, list, f) {
    // take up to n pieces out of the lots `list`; f(lot, k) sees each part
    let left = n;
    for (const l of list) {
      if (!left) break;
      const k = Math.min(left, l.n);
      l.n -= k;
      left -= k;
      f(l, k);
    }
    this.lots = this.lots.filter((l) => l.n > 0);
    return left;
  }
  physical() {
    return (
      this.S -
      (this.err ?? 0) -
      sum(this.lots, (l) => (l.t === "C" && l.fig && !l.there ? l.n : 0)) +
      sum(this.lots, (l) => (["C", "F", "FB"].includes(l.t) && !l.fig && l.there ? l.n : 0))
    );
  }
  apply(e) {
    if (e.k === "undo") {
      // as if the return had never been written
      const t = new Truth(this.literal);
      for (const x of this.log.filter((x) => !e.ids.includes(x.id))) t.apply(x);
      Object.assign(this, {
        err: t.err,
        pend: t.pend,
        S: t.S,
        lots: t.lots,
        seq: t.seq,
        status: t.status,
        log: t.log,
        left: t.left,
      });
      return;
    }
    this.log.push(e);
    if (e.k === "sale" || e.k === "add") this.left[e.line] = ++this.seq;
    const L = this.lots;
    const newest = (a) => [...a].sort((x, y) => y.seq - x.seq);
    switch (e.k) {
      case "sale":
        this.S -= e.q;
        this.status[e.sale] = e.delivered ? "DELIVERED" : "PLACED";
        break;
      case "add":
        this.S -= e.q;
        break;
      case "deliver":
        this.status[e.sale] = "DELIVERED";
        break;
      case "short":
        this.status[e.sale] = "DELIVERED";
        this.push({ t: "T", n: e.q - e.left, sale: e.sale, line: e.line });
        break;
      case "writeBack":
        break;
      case "later": {
        // the order page's question after a cut
        const mine = L.filter(
          (l) => l.line === e.line && ((l.t === "C" && !l.said) || l.t === "K"),
        );
        for (const l of mine)
          if (e.how === "never") {
            if (l.t === "K") this.S += l.n;
            l.t = "C";
            l.said = true;
          } else if (l.t === "C") {
            if (l.fig) this.S -= l.n;
            l.t = "K";
          }
        break;
      }
      case "raise": {
        // the newest cut of the line is taken back first
        if (this.status[e.sale] !== "DELIVERED") {
          this.S -= e.r;
          break;
        }
        const back = [];
        const left = this.use(
          e.r,
          newest(L.filter((l) => l.line === e.line && ["C", "B", "K", "FB"].includes(l.t))),
          (l, k) => {
            if (l.t === "C" && (l.fig || this.literal)) this.S -= k; // a lot the count missed is still with the customer: nothing leaves
            if (l.t === "B") back.push({ ...l, t: "R", n: k });
            if (l.t === "FB") back.push({ ...l, t: "F", n: k });
          },
        );
        for (const b of back) this.push(b);
        this.S -= left;
        break;
      }
      case "cut": {
        if (this.status[e.sale] !== "DELIVERED") {
          this.S += e.c;
          break;
        }
        if (e.how === "keeps") {
          this.push({ t: "K", n: e.c, sale: e.sale, line: e.line });
          break;
        }
        if (e.how === "back") {
          this.S += e.c;
          this.push({ t: "C", n: e.c, sale: e.sale, line: e.line, said: true });
          break;
        }
        let left = e.c;
        if (e.same) {
          // the goods taken off the bill are goods that are back already
          const rank = (l) => (l.rline === e.line ? 0 : l.sale === e.sale ? 1 : 2);
          const cand = L.filter(
            (l) => (l.t === "R" && l.at > this.left[e.line]) || (l.t === "F" && l.sale === e.sale),
          ).sort(
            // back before this line's goods left = other goods
            (a, b) => (a.credit ? 1 : 0) - (b.credit ? 1 : 0) || rank(a) - rank(b) || b.seq - a.seq,
          );
          const moved = [];
          left = this.use(left, cand, (l, k) =>
            moved.push({ ...l, t: l.t === "R" ? "B" : "FB", n: k, line: e.line }),
          );
          for (const m of moved) this.push(m);
        }
        this.S += left;
        this.push({ t: "C", n: left, sale: e.sale, line: e.line, there: e.there !== false });
        break;
      }
      case "ret": {
        let left = e.n;
        const made = [];
        if (e.same) {
          const cand = newest(L.filter((l) => l.t === "C" && (!l.said || e.sameSaid)));
          left = this.use(left, cand, (l, k) => {
            if (e.restock) {
              if (!l.fig) this.S += k;
            } else if (l.fig) this.S -= k; // broken: not on the shelf after all
            made.push({ ...l, t: "B", n: k, rline: e.line, fig: true, there: true });
          });
        }
        const own = L.filter(
          (l) =>
            l.n &&
            (l.t === "K" || l.t === "T") &&
            l.sale === e.sale &&
            (e.line == null || l.line === e.line),
        );
        left = this.use(left, own, (l, k) => {
          if (e.restock) this.S += k;
        });
        if (e.restock) this.S += left;
        for (const m of made) this.push(m);
        this.push({ t: "R", n: left, sale: e.sale, rline: e.line, credit: !!e.credit });
        break;
      }
      case "arrive":
        for (const l of L) if (l.t === "C" && !l.there) l.there = true;
        break;
      case "count":
        this.S = e.typed;
        this.err = e.typo ?? 0; // the figure less the shelf, gone with the next count
        for (const l of L) if (l.t === "C") l.fig = l.there;
        if (e.mine) this.push({ t: "F", n: e.mine, sale: e.sale });
        break;
      case "look": // a count session: the figure is typed now, booked later
        this.pend = e.delta ?? 0;
        for (const l of L) if (l.t === "C") l.look = l.there ? 1 : 0;
        if (e.mine) this.push({ t: "F", n: e.mine, sale: e.sale, fig: false });
        break;
      case "book":
        this.S += this.pend;
        this.pend = 0;
        for (const l of L) {
          if (l.t === "C" && l.look === 1 && !l.fig) {
            this.S += l.n;
            l.fig = true;
          } else if (l.t === "C" && l.look === 0 && l.fig) {
            this.S -= l.n;
            l.fig = false;
          } else if ((l.t === "F" || l.t === "FB") && !l.fig) {
            this.S += l.n;
            l.fig = true;
          }
          delete l.look;
        }
        break;
      case "adjust":
        this.S += e.a;
        if (e.mine) this.push({ t: "F", n: e.mine, sale: e.sale });
        break;
      case "takeBack":
        this.S += e.outAll ?? e.q;
        this.lots = L.filter((l) => l.sale !== e.sale);
        this.status[e.sale] = "GONE";
        break;
    }
  }
}

// ------------------------------------------------------------------ the code before this rule (afe57154e8)
class Master {
  constructor() {
    this.S = 0;
    this.booked = {};
    this.rets = {};
    this.retd = {};
    this.byLine = {};
  }
  move(sale, n) {
    this.S -= n;
    this.booked[sale] = (this.booked[sale] ?? 0) + n;
  }
  apply(e, w) {
    const l = w.line(e.line);
    switch (e.k) {
      case "sale":
      case "add":
        this.move(e.sale, e.q);
        break;
      case "raise":
        this.move(e.sale, pos(Math.max(l.q + e.r, l.d) - Math.max(l.q, l.d)));
        break;
      case "cut":
        if (e.how === "keeps") break;
        if (e.how === "back" || w.sale(e.sale).status !== "DELIVERED") this.move(e.sale, -e.c);
        break;
      case "ret":
        this.S += e.restock ? e.n : 0;
        this.rets[e.id] = e;
        this.retd[e.sale] = (this.retd[e.sale] ?? 0) + e.n;
        if (e.line != null) this.byLine[e.line] = (this.byLine[e.line] ?? 0) + e.n;
        break;
      case "undo":
        for (const id of e.ids) {
          const r = this.rets[id];
          this.S -= r.restock ? r.n : 0;
          this.retd[r.sale] -= r.n;
          if (r.line != null) this.byLine[r.line] -= r.n;
        }
        break;
      case "later":
        if (e.how === "never") this.move(e.sale, -(l.d - l.q));
        break;
      case "count":
        this.S = e.typed;
        break;
      case "look":
        this.pend = e.typed - this.S;
        break;
      case "book":
        this.S += this.pend;
        this.pend = 0;
        break;
      case "adjust":
        this.S += e.a;
        break;
      case "takeBack":
        this.move(e.sale, -e.q);
        break;
    }
  }
  cap(w, sale) {
    // what a return may still take on this sale today
    const live = sum(
      w.sale(sale).lines.filter((l) => !l.struck),
      (l) => Math.max(l.q, l.d),
    );
    return Math.max(live, this.booked[sale] ?? 0) - (this.retd[sale] ?? 0);
  }
}

// ------------------------------------------------------------------ the design with amendment 2
// line: N out, b put back by an unexplained cut, s put back by an answer, kept = taken off the bill but not put back, R returns that count for it,
//       e = of b, pieces the last count ended, for a second one that puts it right
//       m = of b, pieces a typed count did not find (worked out from the count's own row, no field)
// K = what counts of `kept` in this save: never more than is out beyond the bill after it. So a return needs no memory of the kept pieces it used
// F = pieces typed counts found too many, not used yet, with the count's time; cnt = used by a cut of this sale (rows with the reference COUNTED:<order>)
// a return keeps its claims: [line, pieces]
// p = the person's press on the line shown before Save: "all" / "stay" (cut, raise), "other" / "same" (return); none = default
const shift = (from, to, max, ok = () => true) => {
  let n = 0;
  for (const c of from) {
    const k = ok(c) ? Math.min(max - n, c.n) : 0;
    if (k) {
      c.n -= k;
      to.push({ ...c, n: k });
      n += k;
    }
  }
  return n;
};
class Design {
  constructor() {
    this.S = 0;
    this.l = {};
    this.U = {};
    this.rets = {};
    this.sales = [];
    this.retd = {};
    this.cnt = {};
    this.F = [];
    this.clock = 0;
    this.left = {};
    this.u = 0;
  }
  row(line, n) {
    this.l[line].N += n;
    this.S -= n;
  }
  ids(w, sale) {
    return w.sale(sale).lines.map((x) => x.id);
  }
  over(w, i) {
    const x = this.l[i];
    return pos(x.N - x.R - w.line(i).q - x.K);
  } // out beyond the bill and nobody said why: truck
  beyond(w, i) {
    const x = this.l[i],
      l = w.line(i),
      sale = w.s.findIndex((s) => s?.lines.includes(l));
    return pos(x.N - this.R(w, sale, i) - l.q - x.K);
  }
  R(w, sale, id) {
    const x = this.l[id];
    return Math.min(
      x.N,
      x.R + pos(this.U[sale] - sum(this.ids(w, sale), (o) => (o === id ? 0 : this.over(w, o)))),
    );
  }
  free(r) {
    return r.off ? 0 : r.n - sum(r.claims, ([, k]) => k);
  }
  give(r, i, k) {
    // k pieces of return r were the goods of line i
    r.claims.push([i, k]);
    if (r.line != null) this.l[r.line].R -= k;
    else this.U[r.sale] -= k;
    this.l[i].R += k;
  }
  release(i, max) {
    // these goods weren't line i's after all: the return stands on its own line again
    let n = 0;
    for (const r of Object.values(this.rets).reverse())
      if (!r.off)
        for (const c of r.claims) {
          const k = c[0] === i ? Math.min(max - n, c[1]) : 0;
          if (!k) continue;
          c[1] -= k;
          n += k;
          this.l[i].R -= k;
          if (r.line != null) this.l[r.line].R += k;
          else this.U[r.sale] += k;
        }
    for (const r of Object.values(this.rets)) if (!r.off) r.claims = r.claims.filter((c) => c[1]); // an empty claim names no line
    return n;
  }
  settle(w, e, g, press) {
    // a return of these goods that stands on another line or sale now counts for the line that was cut
    let done = 0;
    for (const r of Object.values(this.rets).reverse()) {
      if (r.line === e.line || (r.line == null && r.sale === e.sale)) continue;
      if (r.at < this.left[e.sale] && !press) continue; // received before this order's first piece left: it can't be about them
      const open =
        r.line != null
          ? pos(this.l[r.line].R - pos(this.l[r.line].N - this.l[r.line].K - w.line(r.line).q))
          : pos(this.U[r.sale] - sum(this.ids(w, r.sale), (o) => this.over(w, o)));
      const h = Math.min(g - done, this.free(r), open);
      if (h) {
        this.give(r, e.line, h);
        done += h;
      }
    }
    return done;
  }
  apply(e, w, p) {
    const each = (f) => {
      for (const s of w.s)
        for (const l of s?.lines ?? []) if (this.l[l.id]) f(this.l[l.id], l, w.s.indexOf(s));
    };
    each((x, l, s) => {
      x.k0 = x.K = Math.min(
        x.kept,
        pos(x.N - this.R(w, s, l.id) - l.q + (l.id === e.line && e.k === "cut" ? e.c : 0)),
      );
    });
    this.step(e, w, p);
    if (e.k !== "ret" && e.k !== "undo")
      each((x) => {
        x.kept += x.K - x.k0;
      }); // a return never changes the field
    if (!["count", "look", "book", "adjust"].includes(e.k))
      for (const x of w.sale(e.sale)?.lines ?? [])
        if (this.l[x.id]) {
          const y = this.l[x.id];
          this.u += pos(y.m - y.m0);
          y.m = y.m0 = y.e = 0;
        } // read from the count's row at the next save of this sale, not kept; what no raise used the look still misses (u)
  }
  step(e, w, p) {
    const q = w.line(e.line)?.q,
      d = w.line(e.line)?.d,
      x = this.l[e.line];
    switch (e.k) {
      case "sale":
        this.sales.push(e.sale);
        this.U[e.sale] = 0;
        this.cnt[e.sale] = []; // falls through
      case "add":
        this.l[e.line] = { N: 0, b: 0, s: 0, K: 0, k0: 0, kept: 0, R: 0, m: 0, m0: 0, e: 0 };
        this.left[e.sale] ??= ++this.clock;
        this.row(e.line, e.q);
        break;
      case "raise": {
        if (p === "stay") {
          const k = Math.min(e.r, x.K);
          x.K -= k;
          x.N += e.r - k;
          break;
        } // the kept ones are billed after all; the rest SALE -, ADJUSTMENT +
        if (p === "all") {
          x.b -= Math.min(e.r, x.b);
          this.row(e.line, e.r);
          break;
        }
        const take = (max) => {
          const k = Math.min(left, max);
          left -= k;
          return k;
        };
        let left = e.r;
        const cover = pos(Math.min(x.N, d) - q);
        const u = take(x.b);
        x.b -= u;
        this.row(e.line, u);
        const m = take(x.m);
        x.m -= m;
        x.N += m; // still with the customer: SALE -m, ADJUSTMENT +m
        const kept = Math.min(x.K, cover, left);
        x.K -= kept;
        this.release(e.line, Math.min(left, cover) - kept);
        take(cover); // not cut any more, so the return is of billed goods
        const c = shift(this.cnt[e.sale], this.F, left);
        left -= c;
        x.N += c; // on the shelf since the count: SALE -c, ADJUSTMENT +c
        x.s -= Math.min(left, x.s);
        this.row(e.line, left);
        break;
      }
      case "cut": {
        if (e.how === "keeps") {
          x.K += e.c;
          break;
        }
        if (e.how === "back" || w.sale(e.sale).status !== "DELIVERED") {
          this.row(e.line, -e.c);
          if (e.how) x.s += e.c;
          break;
        }
        if (p === "all") {
          this.row(e.line, -e.c);
          x.b += e.c;
          break;
        }
        const O = pos(x.N - this.R(w, e.sale, e.line));
        let g = O - Math.min(O, q - e.c + x.K + pos(O - x.K - q));
        x.N -= shift(this.F, [], pos(O - x.K - q), (c) => c.at > this.left[e.sale]); // found: first what was left on the truck
        {
          const f = shift(this.F, this.cnt[e.sale], g, (c) => c.at > this.left[e.sale]);
          x.N -= f;
          g -= f; // counted already, since this order's first piece left: SALE +f, ADJUSTMENT -f
          g -= this.settle(w, e, g, p === "stay");
        }
        if (p === "stay") {
          x.K += g;
          break;
        }
        this.row(e.line, -g);
        x.b += g;
        break;
      }
      case "later":
        if (e.how === "never") {
          let n = d - q;
          const k = Math.min(n, x.b);
          x.b -= k;
          x.s += k;
          n -= k; // they are back already
          const t = Math.min(x.K, pos(x.N - this.R(w, e.sale, e.line) - q));
          x.K = 0;
          x.s += t;
          this.row(e.line, -t);
          n = Math.max(n, t);
          this.release(e.line, n - t);
          const v = Math.min(n - t, this.over(w, e.line));
          x.s += v;
          this.row(e.line, -v);
        } else {
          x.K += this.release(e.line, d - q);
          const k = Math.min(x.b, pos(d - pos(x.N - this.R(w, e.sale, e.line))));
          x.K += k;
          this.row(e.line, k);
          x.b = 0;
        } // never more with the customer than was delivered
        break;
      case "ret": {
        if (p && !e.restock) p = p === "stay" ? "other" : "stay"; // ruled later: "Change" to X on broken goods, X leave
        const sale = this.ids(w, e.sale),
          own = e.line != null ? [e.line] : sale;
        const wide = [
          ...own,
          ...sale.filter((i) => !own.includes(i)),
          ...[...this.sales]
            .reverse()
            .filter((s) => s !== e.sale)
            .flatMap((s) => this.ids(w, s)),
        ];
        const out =
          e.line != null
            ? pos(x.N - this.R(w, e.sale, e.line))
            : pos(sum(sale, (i) => this.l[i].N - this.l[i].R) - this.U[e.sale]);
        // Amended after the panel's run: "Change" to 0 moves none, goods left on the truck neither.
        const truck =
          e.line != null
            ? pos(x.N - this.R(w, e.sale, e.line) - q - x.K)
            : pos(sum(sale, (i) => this.over(w, i)) - this.U[e.sale]);
        let rest = p === "stay" ? e.n : pos(e.n - truck);
        const r = (this.rets[e.id] = { ...e, at: ++this.clock, claims: [], took: [] });
        if (e.line != null) x.R += e.n;
        else this.U[e.sale] += e.n;
        const claim = (f) => {
          for (const i of f === "s" ? own : wide) {
            // s only where the return points
            const k = Math.min(rest, this.l[i][f]);
            if (k) {
              this.l[i][f] -= k;
              this.row(i, k);
              rest -= k;
              this.give(r, i, k);
              if (f === "s") r.took.push([i, k, true]);
            }
          }
        };
        if (p !== "other") claim("b");
        r.onTruck = Math.min(this.free(r), truck); // ruled later: undone, these are out again
        if (p === "stay" || (rest > out && p !== "other")) claim("s"); // more than is still out: the answer was wrong
        if (p === "stay" && rest) {
          this.row(own[0], rest);
          r.took.push([own[0], rest]);
          rest = 0;
        } // in the stock figure already, for example since a count
        for (const i of own) {
          const k = Math.min(rest, this.l[i].K);
          if (k) {
            this.l[i].K -= k;
            rest -= k;
          }
        }
        this.S += e.restock ? e.n : 0;
        this.retd[e.sale] = (this.retd[e.sale] ?? 0) + e.n;
        break;
      }
      case "undo": {
        const before = this.S,
          last = this.rets[e.ids.at(-1)];
        for (const id of [...e.ids].reverse()) {
          const r = this.rets[id];
          this.S -= r.restock ? r.n : 0;
          this.retd[r.sale] -= r.n;
          r.off = true;
          // ruled later: what the return took out of stock again comes back too
          for (const [i, k, said] of r.restock || !r.counted ? r.took : []) {
            if (said) this.l[i].s += k;
            this.row(i, -k);
          }
          // what is out beyond the bill now and wasn't before comes back, as if the cut had been made without this return
          const dead = r.counted && !r.restock; // broken, and somebody has counted since: the count saw the shelf
          const keep = (i) => {
            const x = this.l[i];
            x.K = Math.max(x.K, Math.min(x.kept, pos(x.N - this.R(w, r.sale, i) - w.line(i).q)));
          }; // the customer has them again, never more than are still out
          const parts = [
            ...r.claims,
            ...(r.line != null ? [[r.line, r.n - sum(r.claims, ([, k]) => k)]] : []),
          ];
          for (const [i, k] of parts) {
            const was = this.beyond(w, i);
            this.l[i].R -= k;
            keep(i);
            const more = dead ? 0 : pos(this.beyond(w, i) - was),
              stays =
                i === r.line || (r.line == null && this.ids(w, r.sale).includes(i))
                  ? Math.min(more, r.onTruck)
                  : 0,
              back = more - stays;
            r.onTruck -= stays;
            this.row(i, -back);
            this.l[i].b += back;
          }
          if (r.line == null) {
            const ls = this.ids(w, r.sale),
              was = ls.map((i) => this.beyond(w, i));
            this.U[r.sale] -= r.n - sum(r.claims, ([, k]) => k);
            ls.forEach(keep);
            const back = ls.map((i, j) => {
              const more = dead ? 0 : pos(this.beyond(w, i) - was[j]),
                stays = Math.min(more, r.onTruck);
              r.onTruck -= stays;
              return more - stays;
            });
            ls.forEach((i, j) => {
              this.row(i, -back[j]);
              this.l[i].b += back[j];
            });
          }
        }
        if (p) {
          const i = last.claims.at(-1)?.[0] ?? last.line ?? this.ids(w, last.sale)[0],
            k = this.S - before + p.out;
          this.l[i].N += k;
          this.l[i].b = pos(this.l[i].b - k);
          this.S -= k;
        } // the goods are here: a cut had put them back
        break;
      }
      case "count": {
        const diff = e.typed - this.S;
        this.S = e.typed;
        this.saw(diff, e.h);
        break;
      }
      case "look":
        this.pend = e.typed - this.S;
        this.saw(this.pend, e.h);
        break; // the session's line: counted less expected, at the time it was typed
      case "book":
        this.S += this.pend;
        this.pend = 0;
        break;
      case "adjust":
        this.S += e.a;
        break;
      case "takeBack":
        for (const i of this.ids(w, e.sale)) {
          const x = this.l[i];
          this.row(i, -pos(x.N - this.R(w, e.sale, i) - x.K));
          x.b = x.s = 0;
        }
        break;
    }
  }
  saw(diff, h) {
    // somebody looked at the shelf; h = the same for counts that are one look: typed within an hour after the one before, or its "Amend"
    const one = h != null && this.h === h,
      ls = Object.values(this.l).reverse();
    if (!one) {
      this.u = 0;
      for (const x of ls) {
        x.e = 0;
        x.m0 = x.m;
      }
    } // m0: missed by an older look, not this one's to give back
    this.h = h;
    let miss = pos(-diff),
      found = pos(diff);
    if (one) {
      // opposite differences of one look cancel: what one found and no save has used, against what the other misses
      miss -= shift(this.F, [], miss, (c) => c.h === h);
      const k = Math.min(found, this.u);
      this.u -= k;
      found -= k;
      for (const x of ls) {
        const k = Math.min(found, x.m - x.m0);
        x.m -= k;
        x.e += k;
        found -= k;
      }
    }
    if (found) this.F.push({ n: found, at: ++this.clock, h });
    for (const x of ls) {
      x.e += x.b;
      const k = Math.min(miss, x.e);
      x.e -= k;
      x.m += k;
      miss -= k;
      x.b = x.s = 0;
    }
    this.u += miss;
    for (const r of Object.values(this.rets)) r.counted = true;
  }
  cap(w, sale) {
    const ls = w.sale(sale).lines; // the most that ever left: rows with b, or the delivered count of every line, struck ones too
    return (
      Math.max(
        sum(ls, (l) => this.l[l.id].N + this.l[l.id].b),
        sum(ls, (l) => Math.max(l.q, l.d)),
      ) - (this.retd[sale] ?? 0)
    );
  }
}

// ------------------------------------------------------------------ the papers, the same under both systems
class World {
  constructor(press = false) {
    this.s = [];
    this.truth = new Truth();
    this.m = new Master();
    this.d = new Design();
    this.press = press;
    this.refused = null;
    this.undone = new Set();
    this.outAll = {};
  }
  sale(i) {
    return this.s[i];
  }
  line(id) {
    for (const s of this.s) if (s) for (const l of s.lines) if (l.id === id) return l;
    return null;
  }
  shelfGap(i) {
    return pos(
      (this.m.booked[i] ?? 0) -
        sum(
          this.s[i].lines.filter((x) => !x.struck),
          (x) => Math.max(x.q, x.d),
        ),
    );
  }
  end(x) {
    return x.S + (this.open ? x.pend : 0);
  } // what the figure will be once an open count is saved
  right() {
    if (!this.open) return this.truth.S;
    const t = Object.setPrototypeOf(structuredClone(this.truth), Truth.prototype);
    t.apply({ k: "book" });
    return t.S;
  }
  answered(e, l, delivered) {
    // the person reads the line before Save and, piece by piece, gives the right answer where RouteFlow's figure is wrong
    const f = { cut: "c", raise: "r", ret: "n" }[e.k];
    const right = this.right();
    const best = (e, ps) => {
      const tries = [undefined, ...ps].map((p) => {
        const d = Object.setPrototypeOf(structuredClone(this.d), Design.prototype);
        d.apply(e, this, p);
        return [Math.abs(this.end(d) - right), d];
      });
      this.d = tries.reduce((a, b) => (b[0] < a[0] ? b : a))[1];
    };
    const whole = Object.setPrototypeOf(structuredClone(this.d), Design.prototype),
      ids = (x) =>
        Object.keys(this.d.rets).filter((id) => String(id) === String(x) || id.startsWith(`${x}.`));
    whole.apply(e.k === "undo" ? { ...e, ids: e.ids.flatMap(ids) } : e, this);
    if (this.end(whole) === right) return void (this.d = whole); // RouteFlow's figure is right: nothing to press
    if (e.k === "undo")
      for (const id of Object.keys(this.d.rets)
        .filter((id) => e.ids.some((x) => ids(x).includes(id)))
        .reverse())
        best(
          { ...e, ids: [id] },
          Array.from({ length: 2 * this.d.rets[id].n + 1 }, (_, j) => ({
            out: j - this.d.rets[id].n,
          })),
        );
    if (e.k === "undo") return;
    if (!f || e.how || !delivered) return this.d.apply(e, this);
    const keep = l && { ...l };
    for (let i = 0; i < e[f]; i++) {
      const one = { ...e, [f]: 1, ...(e.k === "ret" ? { id: `${e.id}.${i}` } : {}) };
      best(one, e.k === "ret" ? ["other", "stay"] : ["all", "stay"]);
      if (e.k === "cut") l.q--;
      if (e.k === "raise") {
        l.q++;
        l.d = Math.max(l.d, l.q);
      }
    }
    if (l) Object.assign(l, keep);
  }
  apply(e) {
    // false = refused today, or meaningless
    const s = e.sale != null ? this.s[e.sale] : null;
    const l = e.line != null ? this.line(e.line) : null;
    const delivered = s?.status === "DELIVERED";
    // master takes no answer while a return from the Returns page stands on the sale (`holdingReturn`, delivered-line-facts.ts)
    if (
      (e.how || e.k === "later") &&
      Object.values(this.m.rets).some(
        (r) => r.sale === e.sale && r.std !== false && !this.undone.has(r.id),
      )
    )
      return false;
    switch (e.k) {
      case "sale":
        if (s) return false;
        break;
      case "add":
        if (!s || s.status === "GONE" || s.evidence) return false;
        break;
      case "raise":
        if (!l || l.struck || s.status === "GONE") return false;
        break;
      case "cut":
        if (!l || l.struck || e.c > l.q || e.c <= 0 || s.status === "GONE" || s.evidence)
          return false;
        if (
          Object.values(this.m.rets).some(
            (r) => r.line === e.line && r.credit && !this.undone.has(r.id),
          )
        )
          return false;
        if (
          e.how &&
          (!delivered || s.pool || s.counted || e.c > l.q - Math.max(1, this.m.byLine[e.line] ?? 0))
        )
          return false;
        break;
      case "deliver":
        if (s?.status !== "PLACED") return false;
        break;
      case "short":
        if (s?.status !== "PLACED" || s.lines.length !== 1 || l.struck || e.left > l.q)
          return false;
        e.q = l.q;
        break;
      case "writeBack":
        if (!s?.evidence || s.wrote) return false;
        break;
      case "ret":
        if (!delivered || e.n <= 0 || (e.line != null && !l)) return false;
        if (
          e.line != null &&
          (l.struck ||
            e.n > Math.max(l.q, l.d) + this.shelfGap(e.sale) - (this.m.byLine[e.line] ?? 0))
        )
          return false;
        if (e.n > this.m.cap(this, e.sale)) return false;
        if (e.n > this.d.cap(this, e.sale))
          this.refused ??= `${e.n} asked, ${this.d.cap(this, e.sale)} left`;
        break;
      case "undo":
        if (e.ids.some((id) => !this.m.rets[id] || this.undone.has(id))) return false;
        for (const id of e.ids) this.undone.add(id);
        break;
      case "takeBack":
        if (
          !s ||
          s.status === "GONE" ||
          (this.m.retd[e.sale] ?? 0) > 0 ||
          this.truth.lots.some((x) => x.sale === e.sale && x.t !== "C")
        )
          return false;
        if (s.status === "PLACED" && s.lines.some((x) => x.d)) return false;
        e.q = sum(
          s.lines.filter((x) => !x.struck),
          (x) => x.q,
        );
        e.outAll = this.outAll[e.sale];
        break;
      case "later":
        if (
          !l ||
          l.struck ||
          !delivered ||
          s.pool ||
          s.counted ||
          s.evidence ||
          l.has ||
          l.d <= l.q ||
          (this.m.byLine[e.line] ?? 0)
        )
          return false;
        break;
      case "book":
        if (!this.open) return false;
        break;
      case "look":
        if (this.open) return false; // falls through
      case "count":
        if (e.mine && !delivered) return false;
        e.typed = this.truth.physical() + (e.mine ?? 0) + (e.delta ?? 0) + (e.typo ?? 0);
        break;
    }
    if (e.k === "sale" || e.k === "add") this.outAll[e.sale] = (this.outAll[e.sale] ?? 0) + e.q;
    if (e.k === "raise") this.outAll[e.sale] += e.r;
    if (e.k === "cut") this.outAll[e.sale] -= e.c;
    this.truth.apply(e);
    this.m.apply(e, this);
    if (this.press) this.answered(e, l, delivered);
    else this.d.apply(e, this, e.p);
    switch (e.k) {
      case "sale":
        this.s[e.sale] = {
          status: e.delivered ? "DELIVERED" : "PLACED",
          lines: [{ id: e.line, q: e.q, d: e.delivered ? e.q : 0 }],
        };
        break;
      case "add":
        s.lines.push({ id: e.line, q: e.q, d: delivered ? e.q : 0 });
        break;
      case "raise":
        l.q += e.r;
        if (delivered && !s.evidence) l.d = Math.max(l.d, l.q);
        break;
      case "cut":
        l.q -= e.c;
        if (!l.q) l.struck = true;
        if (e.how === "back") l.d = pos(l.d - e.c);
        break;
      case "later":
        if (e.how === "never") l.d = l.q;
        else l.has = true;
        break;
      case "deliver":
        s.status = "DELIVERED";
        for (const x of s.lines) if (!x.struck) x.d = Math.max(x.d, x.q);
        break;
      case "short":
        s.status = "DELIVERED";
        s.evidence = true;
        l.d = e.left;
        break;
      case "writeBack":
        s.wrote = true;
        for (const x of s.lines) {
          x.q = Math.min(x.q, x.d);
          if (!x.q) x.struck = true;
        }
        break;
      case "ret":
        if (e.line == null) s.pool = true;
        break;
      case "book":
        this.open = false;
        break;
      case "look":
        this.open = true; // falls through
      case "count":
      case "adjust":
        for (const x of this.s) if (x) x.counted = true;
        break;
      case "takeBack":
        s.status = "GONE";
        for (const x of s.lines) x.struck = true;
        break;
    }
    return true;
  }
}
// ------------------------------------------------------------------ fixed stories: pieces out in the end, [today, design]
const st = (() => {
  let id = 0;
  const S = (q, x = {}) => ({ k: "sale", sale: 0, line: "A", q, delivered: true, ...x });
  const cut = (c, x = {}) => ({ k: "cut", sale: 0, line: "A", c, same: true, ...x });
  const up = (r, x = {}) => ({ k: "raise", sale: 0, line: "A", r, ...x });
  const ret = (n, x = {}) => ({
    k: "ret",
    id: `r${++id}`,
    sale: 0,
    line: "A",
    n,
    same: true,
    restock: true,
    ...x,
  });
  const add = (q, x = {}) => ({ k: "add", sale: 0, line: "B", q, ...x });
  const undo = (...ids) => ({ k: "undo", ids });
  const count = (x = {}) => ({ k: "count", sale: 0, ...x });
  const look = (x = {}) => ({ k: "look", sale: 0, ...x }),
    book = { k: "book" };
  const later = (how) => ({ k: "later", sale: 0, line: "A", how });
  const B = { sale: 1, line: "B" },
    van = [S(144, { delivered: false }), { k: "short", sale: 0, line: "A", left: 100 }];
  return [
    ["144 delivered, line off", [S(144), cut(144)], 144, 0],
    ["then 48 added", [S(144), cut(144), add(48)], 192, 48],
    [
      "then the 144 come back, written on the 48 and on no line (row 3)",
      [S(144), cut(144), add(48), ret(48, { line: "B" }), ret(96, { line: null })],
      48,
      48,
    ],
    ["10 to 7 to 10 to 12", [S(10), cut(3), up(3), up(2)], 12, 12],
    ["T1 10 to 7, the same 3 returned", [S(10), cut(3), ret(3)], 7, 7],
    ["T1 return undone (row 7)", [S(10), cut(3), ret(3, { id: "u" }), undo("u")], 10, 7],
    ["T1 returned goods broken", [S(10), cut(3), ret(3, { restock: false })], 10, 10],
    [
      "T1, back to 10, return undone",
      [S(10), cut(3), ret(3, { id: "v" }), up(3), undo("v")],
      10,
      10,
    ],
    ["T2 40 to 6, 34 returned", [S(40), cut(34), ret(34)], 6, 6],
    ["T3 then the 6", [S(40), cut(34), ret(34), ret(6)], 0, 0],
    ["T4 returned as 1 and 33", [S(40), cut(34), ret(1), ret(33)], 6, 6],
    ["T5 3 returned, 10 to 7", [S(10), ret(3), cut(3)], 7, 7],
    ["T5 return undone (row 7)", [S(10), ret(3, { id: "w" }), cut(3), undo("w")], 10, 7],
    [
      "keeps 1, that one returned broken, billed again, return undone",
      [S(2), cut(1, { how: "keeps" }), ret(1, { id: "y", restock: false }), up(1), undo("y")],
      2,
      2,
    ],
    ["T6 T5, back to 10", [S(10), ret(3), cut(3), up(3)], 7, 7],
    ["T7 T5, to 12", [S(10), ret(3), cut(3), up(5)], 9, 9],
    ["T8 144 returned, line off, 48 added", [S(144), ret(144), cut(144), add(48)], 48, 48],
    ["100 of 144 returned, line off", [S(144), ret(100), cut(144)], 44, 0],
    ["T9 the customer keeps 3, back to 10", [S(10), cut(3, { how: "keeps" }), up(3)], 10, 10],
    [
      "the customer keeps 3, they come back, that return undone (row 1)",
      [S(10), cut(3, { how: "keeps" }), ret(3, { id: "q" }), undo("q")],
      10,
      10,
    ],
    ["100 of 144 returned, 44 cut, line off", [S(144), ret(100), cut(44), cut(100)], 44, 0],
    ["2 kept, 2 cut, those 2 returned", [S(10), cut(2, { how: "keeps" }), cut(2), ret(2)], 8, 8],
    ["10 to 7, later: never left (row 2)", [S(10), cut(3), later("never")], 7, 7],
    ["10 to 7, later: customer has them (row 2)", [S(10), cut(3), later("has")], 10, 10],
    [
      "T10 back on the shelf 3, then 3 others",
      [S(10), cut(3, { how: "back" }), ret(3, { same: false })],
      4,
      4,
    ],
    [
      "line A cut by 3, the 3 written on line B (row 3)",
      [S(10), add(5), cut(3), ret(3, { line: "B" })],
      12,
      12,
    ],
    [
      "order 1 cut by 3, the 3 written on order 2 (row 3)",
      [S(10), S(10, B), cut(3), ret(3, B)],
      17,
      17,
    ],
    [
      "10 to 7, 2 broken by hand, the 3 returned (row 4)",
      [S(10), cut(3), { k: "adjust", sale: 0, a: -2 }, ret(3)],
      9,
      9,
    ],
    [
      "line off, counted, 6 come back (row 5)",
      [S(6), cut(6), count(), ret(6, { line: null, same: false })],
      -6,
      -6,
    ],
    [
      "200 booked in by hand, line off (row 6)",
      [S(144), { k: "adjust", sale: 0, a: 200 }, cut(144)],
      -56,
      -200,
    ],
    ["T16 count finds 3, to 7", [S(10), count({ mine: 3 }), cut(3)], 7, 7],
    ["then to 4: each found piece once (row 6)", [S(10), count({ mine: 3 }), cut(3), cut(3)], 7, 4],
    [
      "10 to 7, counted and it fits, 3 others come back (row of a count that fits)",
      [S(10), cut(3), count(), ret(3, { same: false })],
      4,
      4,
    ],
    [
      "two orders, a count finds 5 of each, both to 5",
      [S(10), count({ mine: 5 }), S(10, B), count({ ...B, mine: 5 }), cut(5), cut(5, B)],
      10,
      10,
    ],
    [
      "10 to 7, counted and it fits, back to 8, 3 others come back",
      [S(10), cut(3), count(), up(1), ret(3, { same: false })],
      4,
      5,
    ],
    [
      "session: 90 typed (fits), cut to 7, count saved, the same 3 returned",
      [S(10), look(), cut(3), book, ret(3, { credit: true })],
      7,
      7,
    ],
    [
      "session: 93 typed (3 were back, still billed), cut to 7, count saved",
      [S(10), look({ mine: 3 }), cut(3), book],
      7,
      7,
    ],
    [
      "session: 88 typed (2 lost), cut to 7, count saved, back to 10",
      [S(10), look({ delta: -2 }), cut(3), book, up(3)],
      12,
      12,
    ],
    [
      'cut to 7, 5 more by "Add to existing" in a session, the same 3 returned',
      [S(10), cut(3), { k: "adjust", sale: 0, a: 5 }, ret(3, { credit: true })],
      2,
      2,
    ],
    [
      "20 sold in October, the yearly count finds 50, 144 sold in December, line off",
      [S(20), count({ delta: 50 }), S(144, B), cut(144, { ...B, same: false })],
      114,
      -30,
    ],
    [
      "144 of 200 kept, 100 of them returned, return undone, 56 off",
      [
        S(200),
        cut(144, { how: "keeps" }),
        ret(100, { id: "k" }),
        undo("k"),
        cut(56, { same: false }),
      ],
      200,
      144,
    ],
    // two counts of one look (h)
    [
      "144 out, 1,000 too many typed, put right, line off",
      [S(144), count({ typo: 1000, h: 1 }), count({ h: 1 }), cut(144)],
      144,
      0,
    ],
    [
      "the same, 5 sold to somebody else in between",
      [S(144), count({ typo: 1000, h: 1 }), S(5, B), count({ h: 1 }), cut(144)],
      149,
      5,
    ],
    [
      "144 out, 50 too few typed, put right, line off",
      [S(144), count({ typo: -50, h: 1 }), count({ h: 1 }), cut(144)],
      144,
      0,
    ],
    [
      "cut to 100, 50 too few typed, put right, back to 144",
      [S(144), cut(44), count({ typo: -50, h: 1 }), count({ h: 1 }), up(44)],
      100,
      144,
    ],
    [
      "a count finds 3, a later one misses 3 others, to 7",
      [S(10), count({ mine: 3, h: 1 }), count({ delta: -3, h: 2 }), cut(3)],
      10,
      10,
    ],
    [
      "90 fits, cut to 7, within the hour 90 again (the 3 are not here), back to 10",
      [S(10), count({ h: 1 }), cut(3, { there: false }), count({ h: 1 }), up(3)],
      10,
      10,
    ],
    [
      "90 fits, cut to 7, within the hour 93 fits, 3 others come back",
      [S(10), count({ h: 1 }), cut(3), count({ h: 1 }), ret(3, { same: false })],
      4,
      4,
    ],
    [
      "cut to 7, 1,000 too many typed, put right: the 3 are not here, back to 10",
      [S(10), cut(3, { there: false }), count({ typo: 1000, h: 1 }), count({ h: 1 }), up(3)],
      10,
      10,
    ],
    [
      "10 to 7, 50 too few typed, to 6, put right, to 3 (a save in between)",
      [S(10), cut(3), count({ typo: -50, h: 1 }), cut(1), count({ h: 1 }), cut(3)],
      6,
      3,
    ],
    [
      "10 to 7, 2 too few typed, back to 8, put right, to 5",
      [S(10), cut(3), count({ typo: -2, h: 1 }), up(1), count({ h: 1 }), cut(3)],
      8,
      5,
    ],
    [
      "10 and 5 on two lines, first to 7, 50 too few typed, second to 6, put right, first to 4",
      [
        S(10),
        add(5),
        cut(3),
        count({ typo: -50, h: 1 }),
        up(1, { line: "B" }),
        count({ h: 1 }),
        cut(3),
      ],
      13,
      10,
    ],
    [
      "a count finds 3, 3 others missing within the hour, to 7, line not answered",
      [S(10), count({ mine: 3, h: 1 }), count({ delta: -3, h: 1 }), cut(3)],
      10,
      7,
    ],
    [
      '2 sold, 1 off "Back on the shelf", 1 returned on no line, 1 added on a second line and returned there',
      [
        S(2),
        cut(1, { how: "back" }),
        ret(1, { line: null, same: false }),
        add(1),
        ret(1, { line: "B", same: false }),
      ],
      0,
      0,
    ],
    [
      "T12 driver leaves 100 of 144, bill, truck",
      [...van, { k: "writeBack", sale: 0 }, ret(44)],
      100,
      100,
    ],
    ["T13 truck first", [...van, ret(44), { k: "writeBack", sale: 0 }], 100, 100],
    ["T19 143 of 144 kept, 48 added", [S(144), cut(143, { how: "keeps" }), add(48)], 192, 192],
    ["3 others after a cut, line not answered", [S(10), cut(3), ret(3, { same: false })], 7, 7],
    [
      '3 others after a cut, "other pieces"',
      [S(10), cut(3), ret(3, { same: false, p: "other" })],
      7,
      4,
    ],
    ["3 on order 2, then order 1 to 7: held back", [S(10), S(10, B), ret(3, B), cut(3)], 17, 17],
    [
      'the same, others, "put 3 back"',
      [S(10), S(10, B), ret(3, B), cut(3, { same: false, p: "all" })],
      17,
      14,
    ],
    [
      "the 3 on order 2 were credited: the same",
      [S(10), S(10, B), ret(3, { ...B, credit: true }), cut(3)],
      17,
      17,
    ],
    [
      "5 returned and credited in October, 144 sold in December, line off",
      [S(5), ret(5, { credit: true }), S(144, B), cut(144, B)],
      144,
      0,
    ],
    [
      "the same, then 48 added",
      [S(5), ret(5, { credit: true }), S(144, B), cut(144, B), add(48, { line: "C" })],
      192,
      48,
    ],
    ["20 sold, 5 returned, 144 sold, line off", [S(20), ret(5), S(144, B), cut(144, B)], 159, 15],
    [
      "10 sold, 5 returned, 10 more on a second line, that line to 7, line not answered",
      [S(10), ret(5), add(10, { line: "B" }), cut(3, { line: "B" })],
      15,
      15,
    ],
    [
      'the same, "put all 3 back"',
      [S(10), ret(5), add(10, { line: "B" }), cut(3, { line: "B", p: "all" })],
      15,
      12,
    ],
    [
      'keeps 1, back 1, raise 1 from the shelf: "take it from the shelf"',
      [S(3), cut(1, { how: "keeps" }), cut(1, { how: "back" }), up(1, { p: "all" }), cut(1)],
      2,
      2,
    ],
    [
      'both orders out, then 100 returned on order 2, 144 off order 1, "all"',
      [S(144), S(200, B), ret(100, { ...B, credit: true }), cut(144, { same: false, p: "all" })],
      244,
      100,
    ],
  ];
})();
let seed;
const rnd = () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const ri = (a, b) => a + Math.floor(rnd() * (b - a + 1));
const pick = (a) => a[Math.floor(rnd() * a.length)];
const PROFILES = {
  one: {
    sales: 1,
    add: false,
    ops: ["raise", "cut", "cut", "off", "back", "keeps", "ret", "ret", "undo", "count0", "later"],
  },
  lines: {
    sales: 1,
    add: true,
    ops: [
      "raise",
      "cut",
      "cut",
      "off",
      "back",
      "keeps",
      "ret",
      "ret",
      "undo",
      "count0",
      "later",
      "add",
    ],
  },
  sales: { sales: 2, add: false, ops: ["raise", "cut", "cut", "off", "ret", "ret", "ret", "undo"] },
  months: {
    sales: 1,
    more: 4,
    add: true,
    ops: ["sale", "sale", "raise", "cut", "cut", "off", "ret", "ret", "undo", "add"],
  }, // a customer who keeps ordering: later sales leave after earlier returns
  counts: {
    sales: 1,
    add: false,
    ops: ["raise", "cut", "cut", "off", "ret", "ret", "count", "count", "arrive", "adjust"],
  },
  year: {
    sales: 1,
    more: 4,
    add: true,
    ops: [
      "sale",
      "sale",
      "raise",
      "cut",
      "cut",
      "off",
      "ret",
      "ret",
      "undo",
      "count",
      "count",
      "add",
    ],
  }, // the same customer, with stock counts in between
  session: {
    sales: 1,
    add: false,
    ops: [
      "raise",
      "cut",
      "cut",
      "off",
      "ret",
      "ret",
      "undo",
      "look",
      "look",
      "book",
      "book",
      "arrive",
    ],
  }, // counts typed in a session and saved later
  typed: {
    sales: 1,
    more: 3,
    add: true,
    ops: [
      "sale",
      "raise",
      "cut",
      "cut",
      "off",
      "ret",
      "ret",
      "undo",
      "typo",
      "typo",
      "again",
      "count",
      "arrive",
    ],
  }, // counts with a mistyped figure, put right at once or after the next step
  open: {
    sales: 1,
    add: true,
    undelivered: true,
    ops: ["raise", "cut", "off", "deliver", "short", "writeBack", "ret", "takeBack", "add"],
  },
  all: {
    sales: 2,
    add: true,
    undelivered: true,
    ops: [
      "raise",
      "cut",
      "cut",
      "off",
      "back",
      "keeps",
      "ret",
      "ret",
      "undo",
      "count",
      "arrive",
      "adjust",
      "add",
      "later",
      "deliver",
      "short",
      "writeBack",
      "takeBack",
    ],
  },
};
let P;
let nextLine, nextRet, hour, owed;
const live = (w, s) => w.s[s].lines.filter((l) => !l.struck);
function returnChunks(w, n, how) {
  // how RouteFlow writes a return down
  const { restock, tick, sameSaid } = how;
  const std = rnd() < 0.5,
    credit = !std || rnd() < 0.5;
  const same = rnd() < (credit ? 0.1 : 0.8); // the same piece is seldom credited AND taken off the bill
  const base = {
    k: "ret",
    std,
    same,
    restock,
    ...(credit ? { credit } : {}),
    ...(tick ? { tick } : {}),
    ...(sameSaid ? { sameSaid } : {}),
  };
  const sales = w.s.map((s, i) => i).filter((i) => w.s[i]?.status === "DELIVERED");
  if (!sales.length) return null;
  if (std) {
    // Returns page: the person picks the sale and its line
    const s = pick(sales),
      ls = live(w, s);
    if (ls.length) {
      const l = pick(ls);
      const k = Math.min(n, l.q);
      return k > 0 ? [{ ...base, id: `r${nextRet++}`, sale: s, line: l.id, n: k }] : null;
    }
    const k = Math.min(n, w.m.cap(w, s));
    return k > 0 ? [{ ...base, id: `r${nextRet++}`, sale: s, line: null, n: k }] : null;
  }
  // return inside an order, at the counter, on the customer page, from the invoice: RouteFlow picks (billed pieces first, newest sale first)
  const pref = rnd() < 0.5 ? pick(sales) : null;
  const order = [...sales].reverse();
  const groups = pref == null ? [order] : [[pref], order.filter((s) => s !== pref)];
  const out = [];
  let left = n;
  const takenLine = {},
    takenSale = {};
  const put = (s, line, k) => {
    if (k <= 0) return;
    out.push({ ...base, id: `r${nextRet++}`, sale: s, line, n: k });
    takenSale[s] = (takenSale[s] ?? 0) + k;
    if (line != null) takenLine[line] = (takenLine[line] ?? 0) + k;
    left -= k;
  };
  for (const g of groups) {
    for (const s of g)
      for (const l of live(w, s))
        put(s, l.id, Math.min(left, pos(l.q - (w.m.byLine[l.id] ?? 0) - (takenLine[l.id] ?? 0))));
    for (const s of g) put(s, null, Math.min(left, pos(w.m.cap(w, s) - (takenSale[s] ?? 0))));
  }
  return out.length ? out : null;
}
// a cut is about goods that came back on a return without credit (80 of 100), seldom about credited ones (same sale 40, other sale 10)
function sameOdds(w, s) {
  const L = w.truth.lots;
  if (L.some((l) => l.t === "F" || (l.t === "R" && !l.credit))) return 0.8;
  return L.some((l) => l.t === "R" && l.sale === s) ? 0.4 : 0.1;
}
function propose(w) {
  if (owed && !--owed) return [{ k: "count", sale: 0, h: hour }]; // put right after the next step
  const op = pick(P.ops);
  const s = ri(0, w.s.length - 1),
    ls = live(w, s),
    l = ls.length ? pick(ls) : null,
    n = ri(1, 5);
  const delivered = w.s[s].status === "DELIVERED";
  switch (op) {
    case "raise":
      return l && [{ k: "raise", sale: s, line: l.id, r: n }];
    case "cut":
      return l && l.q > 1
        ? [
            {
              k: "cut",
              sale: s,
              line: l.id,
              c: Math.min(n, l.q - 1),
              same: rnd() < sameOdds(w, s),
              ...(P.ops.includes("arrive") && rnd() < 0.3 ? { there: false } : {}),
            },
          ]
        : null;
    case "off":
      return (
        l && [
          {
            k: "cut",
            sale: s,
            line: l.id,
            c: l.q,
            same: rnd() < sameOdds(w, s),
            ...(P.ops.includes("arrive") && rnd() < 0.3 ? { there: false } : {}),
          },
        ]
      );
    case "back":
    case "keeps":
      return l && delivered
        ? [{ k: "cut", sale: s, line: l.id, c: Math.min(n, pos(l.q - 1)), how: op }]
        : null;
    case "ret":
      return returnChunks(w, n, {
        same: rnd() < 0.7,
        restock: rnd() < 0.9,
        tick: false,
        sameSaid: false,
      });
    case "undo": {
      const r = Object.values(w.m.rets).filter((r) => !w.undone.has(r.id));
      if (!r.length) return null;
      const g = pick(r).g;
      return [{ k: "undo", ids: r.filter((x) => x.g === g).map((x) => x.id) }];
    }
    case "typo": {
      const wrong = {
        k: "count",
        sale: s,
        typo: pick([-9, -5, -1, 1, 5, 9]),
        h: ++hour,
        ...(delivered && rnd() < 0.3 && l && l.q > 1 ? { mine: 1 } : {}),
      };
      if (rnd() < 2 / 3) return [wrong, { k: "count", sale: s, h: hour }];
      owed = 2;
      return [wrong];
    }
    case "again":
      return hour ? [{ k: "count", sale: s, h: hour }] : null; // the shelf counted once more within the hour
    case "count0":
      return [{ k: "count", sale: s, delta: 0 }];
    case "count":
      return [
        {
          k: "count",
          sale: s,
          delta: pick([0, 0, 0, -2, 2]),
          ...(delivered && rnd() < 0.3 && l && l.q > 1 ? { mine: 1 } : {}),
        },
      ];
    case "look":
      return [
        {
          k: "look",
          sale: s,
          delta: pick([0, 0, 0, -2, 2]),
          ...(delivered && rnd() < 0.3 && l && l.q > 1 ? { mine: 1 } : {}),
        },
      ];
    case "book":
      return [{ k: "book" }];
    case "arrive":
      return [{ k: "arrive" }];
    case "adjust":
      return [{ k: "adjust", sale: s, a: pick([-2, 5]) }];
    case "sale":
      return w.s.length < P.more
        ? [{ k: "sale", sale: w.s.length, line: `S${w.s.length}`, q: ri(2, 9), delivered: true }]
        : null;
    case "add":
      return P.add && w.s[s].lines.length < 3
        ? [{ k: "add", sale: s, line: `L${nextLine++}`, q: n }]
        : null;
    case "later":
      return l && [{ k: "later", sale: s, line: l.id, how: pick(["never", "has"]) }];
    case "deliver":
      return [{ k: "deliver", sale: s }];
    case "short":
      return l && [{ k: "short", sale: s, line: l.id, left: ri(0, l.q) }];
    case "writeBack":
      return [{ k: "writeBack", sale: s }];
    case "takeBack":
      return [{ k: "takeBack", sale: s }];
  }
}
/** Random chains of steps, repeatable by their seed: `each(world, answered)` gets every finished one. */
function chains(name, count, seed0, each) {
  P = PROFILES[name];
  seed = seed0;
  for (let run = 0; run < count; run++) {
    nextLine = 1;
    nextRet = 1;
    hour = 0;
    owed = 0;
    const w = new World(),
      v = new World(true);
    for (let i = 0; i < P.sales; i++) {
      const e = {
        k: "sale",
        sale: i,
        line: `S${i}`,
        q: ri(2, 9),
        delivered: !P.undelivered || rnd() < 0.5,
      };
      w.apply({ ...e });
      v.apply({ ...e });
    }
    for (let k = ri(1, 7); k > 0; k--) {
      const gr = propose(w);
      if (!gr) continue;
      let done = 0;
      for (const e of gr) {
        if (!w.apply({ ...e })) break;
        v.apply({ ...e });
        done++;
      }
      if (done && done < gr.length) break;
    }
    each(w, v);
  }
}

module.exports = { Design, World, stories: st, kinds: Object.keys(PROFILES), chains };
