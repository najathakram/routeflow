/**
 * W-3458, W-3360, W-3520: the reading of the ledger behind the average cost, pure. `Book` writes the rows the live writers
 * write (receive, void, back to draft, box-size answer, Set cost, landed charge, sale) and replays through `foldStory`.
 * Figures are worked out by hand from the documents: `pieces@cost`. "Before" is what `foldLedger` alone gave.
 */
import { MovementType, Prisma } from "@prisma/client";
import * as fs from "fs";
import * as path from "path";
import type { PackIntroRow } from "../products/pack-intro-undo";
import {
  BILL_VOID_SHORTFALL_NOTE,
  billReceiptNote,
  billReversalNote,
  poReversalNote,
} from "./bill-revert";
import { nextAverageCost, reverseAverageCost } from "./costing";
import { foldLedger, type FoldRow } from "./fold-ledger";
import { COST_AS_TYPED_NOTE, foldStory, withBillDates, type StoryRow } from "./ledger-story";

const dec = (n: Prisma.Decimal.Value) => new Prisma.Decimal(n);
const r4 = (n: Prisma.Decimal.Value) => dec(n).toDecimalPlaces(4);
const same = (x: Prisma.Decimal, y: Prisma.Decimal) => x.sub(y).abs().lte(0.0002);
const DAY = 86_400_000;
const START = Date.UTC(2026, 0, 1);

type Row = StoryRow & { effectiveAt: Date };
type Line = [qty: number, cost: number];
type Bill = { lines: Line[]; day: number; pack: number; stated?: boolean };
type Edit = Partial<Bill> & { qty?: number; cost?: number };

class Book {
  rows: Row[] = [];
  answers: PackIntroRow[] = [];
  stock = dec(0);
  avg: Prisma.Decimal | null = null;
  standard = false;
  /** What the list marks: a cost per changed price, "set" for a Set cost read as the unit put right. */
  check: string[] = [];
  private bills: Record<string, Bill> = {};
  private day = 0;
  private n = 0;
  private stamp = START;
  /** When each bill of a number was made: a deleted bill's number is given out again. `unlogged`: no deletion is on record. */
  private made: Record<string, Date[]> = {};
  unlogged = false;
  /** `raw`: as before W-3458, `foldLedger` alone and a replay only when something later is on record. */
  constructor(
    private readonly po = false,
    private readonly raw = false,
  ) {}

  /** A new day: everything written next carries it. */
  private step() {
    this.day += 1;
    this.stamp = START + this.day * DAY;
  }
  private put(
    row: Partial<Omit<Row, "quantity">> & { quantity?: Prisma.Decimal.Value; day?: number },
  ) {
    const { day, quantity, ...more } = row;
    this.stock = this.stock.add(quantity ?? 0);
    const createdAt = new Date(this.stamp++);
    const made: Row = {
      id: `m${String(++this.n).padStart(4, "0")}`,
      type: MovementType.PURCHASE,
      quantity: dec(quantity ?? 0),
      unitCost: null,
      costValue: null,
      reference: null,
      notes: null,
      reasonNote: null,
      avgCostAfter: this.avg,
      createdAt,
      effectiveAt: day == null || day === this.day ? createdAt : new Date(START + day * DAY),
      ...more,
    };
    this.rows.push(made);
    return made;
  }
  /** `later`: something dated after the change is on record. `back`: only the reading asks for this replay. */
  private replay(later = true, back = false) {
    if (this.standard || !(later || (back && !this.raw))) return;
    const rows = [...this.rows]
      .sort(
        (x, y) =>
          +x.effectiveAt - +y.effectiveAt || +x.createdAt - +y.createdAt || (x.id < y.id ? -1 : 1),
      )
      .map((m) => ({
        ...m,
        billsFrom: this.made[m.reference ?? ""]?.slice(this.unlogged ? -1 : 0),
      }));
    const opts = { isStandard: false, averageCost: null };
    const { stock, avg, unplaceableAtStock, check } = this.raw
      ? { ...foldLedger(rows, opts), check: [] }
      : foldStory(rows, this.answers, opts);
    this.check = check;
    expect(stock.toString()).toBe(this.stock.toString());
    if (unplaceableAtStock != null) throw new Error("refused");
    if (avg && !avg.eq(this.avg ?? -1)) {
      this.avg = avg;
      this.put({ type: MovementType.COST_BASIS, unitCost: avg, reference: "RECOMPUTE:spec" });
    }
  }
  private later = (from: Date) => this.rows.some((m) => m.effectiveAt > from);
  private note = (no: string) => (this.po ? null : billReceiptNote(no));
  private since = (m: Row) =>
    this.answers.reduce(
      (f, a) => (a.at > m.createdAt && a.reading === "box" ? f * Number(a.to) : f),
      1,
    );

  bill(no: string, qty: number, cost: number, more: Partial<Bill> = {}) {
    this.bills[no] = { lines: [[qty, cost]], day: this.day + 1, pack: 1, ...more };
    (this.made[no] ??= []).push(new Date(this.stamp++));
    return this.receive(no);
  }
  receive(no: string, { qty, cost, ...edit }: Edit = {}) {
    this.step();
    const b = Object.assign(this.bills[no], edit);
    if (qty ?? cost) b.lines = [[qty ?? b.lines[0][0], cost ?? b.lines[0][1]]];
    const day = Math.min(b.day, this.day);
    const reasonNote = b.stated ? COST_AS_TYPED_NOTE : null;
    for (const [n, each] of b.lines) {
      const quantity = dec(n).mul(b.pack);
      const unitCost = r4(r4(each).div(b.pack));
      if (!this.standard) this.avg = nextAverageCost(this.stock, this.avg, quantity, unitCost);
      const notes = this.note(no);
      const row = this.put({ quantity, unitCost, reference: no, notes, reasonNote, day });
      const back = this.rows.some(
        (m) => m.reference === no && Number(m.quantity) < 0 && m.createdAt > this.made[no].at(-1)!,
      );
      this.replay(this.later(row.effectiveAt), back);
    }
    return this;
  }
  /** `back`: to draft, where a line of a bill older than a Boxes answer takes the box size. */
  private undo(no: string, back: boolean, filed: boolean) {
    this.step();
    const gone = this.rows.map((m) => m.notes ?? "").join("\n");
    const live = this.rows.filter(
      (m) =>
        m.type === MovementType.PURCHASE &&
        m.reference === no &&
        Number(m.quantity) > 0 &&
        !gone.includes(`reverses ${m.id}`),
    );
    const parts = live.map((m) => ({ m, n: this.since(m) }));
    let [stock, avg] = [this.stock, this.avg];
    for (const { m, n } of parts) {
      const quantity = dec(m.quantity).mul(n);
      if (avg && !this.standard)
        avg = reverseAverageCost(stock, avg, quantity, dec(m.unitCost ?? 0).div(n)) ?? avg;
      stock = stock.sub(quantity);
    }
    const day = (m: Row) => (filed ? this.day : (+m.effectiveAt - START) / DAY);
    for (const { m } of parts)
      this.put({
        quantity: dec(m.quantity).neg(),
        unitCost: m.unitCost,
        reference: no,
        notes: (this.po ? poReversalNote : billReversalNote)(m.id),
        ...(filed ? {} : { effectiveAt: m.effectiveAt }),
        day: day(m),
      });
    if (parts.some((p) => p.n > 1)) {
      const closing = {
        reference: no,
        notes: `${BILL_VOID_SHORTFALL_NOTE}${no}: in today's pieces`,
      };
      const rest = parts.reduce((t, { m, n }) => t.add(dec(m.quantity).mul(n - 1)), dec(0));
      this.put({ ...closing, type: MovementType.ADJUSTMENT, quantity: rest.neg() });
      if (avg) this.put({ ...closing, type: MovementType.COST_BASIS, unitCost: avg });
      if (back) this.bills[no].pack = parts[0].n;
    }
    this.avg = avg;
    this.replay(
      live.some((m) => this.later(m.effectiveAt)),
      filed,
    );
    return this;
  }
  void = (no: string) => this.undo(no, false, false);
  voidFiled = (no: string) => this.undo(no, false, true);
  back = (no: string) => this.undo(no, true, false);
  again = (no: string, edit: Edit = {}) => this.back(no).receive(no, edit);

  answer(to: number, reading: "box" | "piece", costAnswer?: "box" | "piece") {
    this.step();
    const text = `Units per box set to ${to}`;
    const was = this.avg;
    if (reading === "box") {
      this.put({
        type: MovementType.ADJUSTMENT,
        quantity: this.stock.mul(to - 1),
        reasonNote: text,
      });
      if (was) {
        this.avg = r4(was.div(to));
        this.put({ type: MovementType.COST_BASIS, unitCost: this.avg, notes: text });
      }
    }
    if (was && costAnswer && costAnswer !== reading) {
      this.avg = costAnswer === "box" ? r4(was.div(to)) : was;
      const notes = `Cost per box entered at pack of ${to}`;
      this.put({ type: MovementType.COST_BASIS, unitCost: this.avg, notes });
    }
    // The audit row never carries the stamp of the rows.
    this.answers.push({ id: `a${this.n}`, at: new Date(this.stamp + 7), reading, to, costAnswer });
    return this;
  }
  type(cost: number, notes: string | null = null) {
    this.step();
    this.avg = dec(cost);
    this.put({ type: MovementType.COST_BASIS, unitCost: this.avg, notes });
    return this;
  }
  /** A cost on the product with no row behind it. */
  known(cost: number) {
    this.avg = dec(cost);
    return this;
  }
  sell(pieces: number) {
    this.step();
    this.put({ type: MovementType.SALE, quantity: -pieces });
    return this;
  }
  /** A shelf count or a return: pieces without a cost. */
  count(pieces: number) {
    this.step();
    this.put({ type: MovementType.ADJUSTMENT, quantity: pieces });
    return this;
  }
  charge(value: number, sameDay = false) {
    if (!sameDay) this.step();
    this.avg = r4(
      this.stock
        .mul(this.avg as Prisma.Decimal)
        .add(value)
        .div(this.stock),
    );
    // Dated the morning of the day it's posted.
    this.put({
      type: MovementType.LANDED_COST,
      costValue: dec(value),
      effectiveAt: new Date(START + this.day * DAY - 1),
    });
    this.replay();
    return this;
  }
  purchase(qty: number, cost: number, day: number) {
    this.step();
    this.avg = nextAverageCost(this.stock, this.avg, dec(qty), dec(cost));
    this.put({ quantity: qty, unitCost: dec(cost), day });
    this.replay();
    return this;
  }
  recompute() {
    this.replay();
    return this;
  }
  get now() {
    return `${this.stock}@${this.avg}`;
  }
}

/** A = 50 at 10, B = 50 at 12. */
const two = (a: [number, number] = [50, 10], b: [number, number] = [50, 12]) =>
  new Book().bill("A", ...a).bill("B", ...b);
/** Then "Boxes" of 5, and what the cost was for: 500 pieces at 11.00 for a piece, at 2.20 for a box. */
const boxed = (cost: "box" | "piece" = "piece") => two().answer(5, "box", cost);

describe("W-3458: the average is worked out from the product's own receipts", () => {
  type Case = [name: string, right: string, story: () => Book];
  // Numbers: section 5 of the decision of 2026-12-29. Third column on the right: what the raw fold gave.
  // prettier-ignore
  const DECISION: Case[] = [
    ["1 A voided", "250@12", () => boxed().void("A")],
    ["2 A put back", "250@12", () => boxed().back("A")],
    ["2 received again on its own date", "500@11", () => boxed().again("A")],
    ["3 received again with today's date", "500@11", () => boxed().again("A", { day: 99 })],
    ["5 300 sold in between", "200@11", () => boxed().sell(300).again("A")],
    ["6 the same, for a box", "200@2.2", () => boxed("box").sell(300).again("A")],
    ["7 a dear bill, for a box, 200 sold", "300@4", () => two([50, 10], [50, 30]).answer(5, "box", "box").sell(200).again("B")],
    ["8 late bill below zero", "30@11.8182", () => boxed().sell(520).bill("C", 10, 100, { day: 1.5, pack: 5 })],
    ["9 corrected to 11, today's date", "500@7.1", () => boxed().again("A", { cost: 11, day: 99 })],
    ["9 corrected to 11, own date", "500@7.1", () => boxed().again("A", { cost: 11 })],
    ["10 corrected to 10.50", "500@7.05", () => boxed().again("A", { cost: 10.5, day: 99 })],
    ["11 the small dear bill corrected to 21", "500@9.42", () => two([90, 10], [10, 20]).answer(5, "box", "piece").again("B", { cost: 21 })],
    ["12 retyped as a box, 50", "500@11", () => boxed().again("A", { cost: 50 })],
    ["12 retyped as a box, 55", "500@11.5", () => boxed().again("A", { cost: 55 })],
    ["14 nothing left, back and again", "0@11", () => boxed().sell(500).again("A")],
    ["15 all sold, A voided", "-250@12", () => boxed().sell(500).void("A")],
    ["16 a late bill", "1000@11.5", () => boxed().bill("C", 100, 60, { day: 1.5, pack: 5 })],
    ["16 then A voided", "750@12", () => boxed().bill("C", 100, 60, { day: 1.5, pack: 5 }).void("A")],
    ["17 100 sold, A voided", "150@12", () => boxed().sell(100).void("A")],
    ["18 a cost typed to put the unit right", "80@4", () => new Book().bill("A", 10, 14).answer(2, "box", "piece").bill("B", 80, 4).type(4.6).void("A")],
    ["19 two bills voided one after the other", "40@19", () => new Book().bill("A", 60, 18).answer(2, "box", "piece").bill("B", 40, 19).bill("C", 90, 5).void("A").void("C")],
    ["20 back, again, back, again", "500@11", () => boxed().again("A").again("A", { day: 99 })],
    ["20 then voided", "250@12", () => boxed().again("A").again("A", { day: 99 }).void("A")],
    ["22 Pieces, for a box, A voided", "50@2.4", () => two().answer(5, "piece", "box").void("A")],
    ["back to draft, stated as 250 pieces at 2.00", "500@7", () => boxed().again("A", { qty: 250, cost: 2, pack: 1, stated: true })],
    ["the same, put back and received once more", "500@7", () => boxed().again("A", { qty: 250, cost: 2, pack: 1, stated: true }).again("A")],
    ["12 corrected to 30", "500@9", () => boxed().again("A", { cost: 30 })],
    ["corrected to 11, then put back and received again", "500@7.1", () => boxed().again("A", { cost: 11 }).again("A")],
    ["corrected to 11, then to 10 again", "500@7", () => boxed().again("A", { cost: 11 }).again("A", { cost: 10 })],
    ["7th: Boxes, cost not asked, Set cost 11, A voided", "250@12", () => two().answer(5, "box").type(11).void("A")],
    ["the same, B voided", "250@10", () => two().answer(5, "box").type(11).void("B")],
  ];
  it.each(DECISION)("%s: %s", (_name, right, story) => expect(story().now).toBe(right));

  it("13 costing switched to average after Boxes, the first bill voided: only the 2.40 goods are left", () => {
    const b = new Book();
    b.standard = true;
    b.bill("A", 50, 10).answer(5, "box");
    b.standard = false;
    expect(b.bill("B", 1000, 2.4).void("A").now).toBe("1000@2.4");
  });

  // prettier-ignore
  const BASE: Case[] = [
    ["typed 10 on 50, then 50 at 6 dated before it", "100@8", () => new Book().bill("A", 50, 6).type(10).purchase(50, 6, 1.5)],
    ["typed 10 on 50, its own bill back and again", "50@10", () => new Book().bill("A", 50, 6).type(10).again("A")],
    ["the same with today's date", "50@10", () => new Book().bill("A", 50, 6).type(10).again("A", { day: 99 })],
    ["the same with a second bill of 50 at 14", "100@10", () => new Book().bill("A", 50, 6).bill("B", 50, 14).type(10).again("A", { day: 99 })],
    ["the same alone, back with 80", "80@8.5", () => new Book().bill("A", 50, 6).type(10).again("A", { qty: 80, day: 99 })],
    ["typed 10 on 50, its bill comes back with 80", "80@8.5", () => new Book().bill("A", 50, 6).type(10).again("A", { qty: 80 })],
    ["typed 10, one of two bills voided", "50@10", () => new Book().bill("A", 50, 6).bill("B", 50, 14).type(10).void("A")],
    ["the same, in a filed month", "50@10", () => new Book().bill("A", 50, 6).bill("B", 50, 14).type(10).voidFiled("A")],
    ["a landed charge posted after a typed cost, dated the same morning", "50@12", () => new Book().bill("A", 50, 6).type(10).charge(100, true)],
    ["Boxes, typed 3, first bill back and again", "500@3", () => boxed("box").type(3).again("A")],
    ["oversold, back and again", "400@2.2", () => boxed("box").sell(100).sell(500).bill("C", 100, 11, { pack: 5 }).again("A")],
    ["two box answers, first bill back and again", "1000@1.1", () => boxed("box").answer(2, "box", "box").again("A")],
    ["a price typed by hand holds after a void", "250@11.5", () => boxed().type(11.5).void("A")],
    ["A's unit put right with Set cost, A voided", "250@2.4", () => boxed().type(2.2).void("A")],
    ["the same, Set cost before the answer", "250@2.4", () => two().type(2.2).answer(5, "box", "piece").void("A")],
    ["a bill rewritten in pieces, then Pieces and a box, back and again", "200@2.2", () => new Book().bill("A", 20, 50).again("A", { qty: 100, cost: 10 }).bill("B", 100, 12).answer(5, "piece", "box").again("A")],
    ["Pieces and a box corrected by Boxes and a piece, A voided", "250@2.4", () => two().answer(5, "piece", "box").answer(5, "box", "piece").void("A")],
    ["three bills, one voided, 13 typed, one voided", "250@13", () => two().bill("C", 50, 14).answer(5, "box", "piece").void("A").type(13).void("B")],
    ["100 at 10, 80 sold, 100 at 6 dated before the sale", "120@8", () => new Book().bill("A", 100, 10).sell(80).purchase(100, 6, 1.5)],
    ["a purchase order edited after Pieces and a box", "100@2.2", () => new Book(true).bill("A", 50, 10).bill("B", 50, 12).answer(5, "piece", "box").again("A")],
  ];
  it.each(BASE)("%s: %s", (_name, right, story) => expect(story().now).toBe(right));

  // Stories the readers of bdca34e21b found: a figure that merely equals another one proves nothing.
  const lines = (...of: Line[]) => ({ lines: of });
  // prettier-ignore
  const READERS: Case[] = [
    ["typed 10 where 10 was the average, then Boxes and a box, back and again today", "250@2", () => new Book().bill("A", 50, 10).type(10).answer(5, "box", "box").again("A", { day: 99 })],
    ["the same with two bills, typed 11, own date", "500@2.2", () => two().type(11).answer(5, "box", "box").again("A")],
    ["the same with two bills, typed 11, today", "500@2.2", () => two().type(11).answer(5, "box", "box").again("A", { day: 99 })],
    ["two lines, 4 and 2, Pieces of 2 and a box, back and again", "100@1.5", () => new Book().bill("A", 0, 0, lines([50, 4], [50, 2])).answer(2, "piece", "box").again("A")],
    ["two lines, 2 and 10, Boxes of 5 and a piece, back and again", "300@8.6667", () => new Book().bill("A", 0, 0, lines([10, 2], [50, 10])).answer(5, "box", "piece").again("A")],
    ["the same, the other line first", "300@8.6667", () => new Book().bill("A", 0, 0, lines([50, 10], [10, 2])).answer(5, "box", "piece").again("A")],
    ["put back and deleted, its number on a new bill of 250 at 2.50", "250@2.5", () => new Book().bill("A", 50, 10).answer(5, "box", "piece").back("A").bill("A", 250, 2.5)],
    ["the same with a second bill", "500@7.25", () => boxed().back("A").bill("A", 250, 2.5)],
    ["the same number on 50 boxes at 10", "250@2", () => new Book().bill("A", 50, 10).answer(5, "box", "piece").back("A").bill("A", 50, 10, { pack: 5 })],
    ["the new bill of that number put back and received again itself", "500@7.25", () => boxed().back("A").bill("A", 250, 2.5).again("A")],
    ["a new price that is the other unit's figure too, back at 10", "180@2", () => new Book().bill("A", 90, 4).answer(2, "box", "piece").type(2).again("A", { cost: 10 })],
    ["one line corrected to the other's price", "400@1", () => new Book().bill("A", 0, 0, lines([50, 4], [30, 2])).answer(5, "box", "piece").again("A", lines([50, 2], [30, 2]))],
    ["the same, the lines turned round", "400@1", () => new Book().bill("A", 0, 0, lines([50, 4], [30, 2])).answer(5, "box", "piece").again("A", lines([30, 2], [50, 2]))],
    ["the same with 50 and 50", "500@1.2", () => new Book().bill("A", 0, 0, lines([50, 4], [50, 2])).answer(5, "box", "piece").again("A", lines([50, 2], [50, 2]))],
    ["three edits of two equal lines", "40@3.15", () => new Book().bill("A", 0, 0, lines([10, 6], [10, 3])).answer(2, "box", "piece").again("A", lines([10, 6], [10, 6])).again("A").again("A", lines([10, 6.6], [10, 6]))],
  ];
  // A cost typed while a bill is back in draft isn't on that bill's goods.
  const drafted = (cost: number, edit: Edit = {}) =>
    two([50, 6], [50, 14])
      .back("A")
      .type(cost)
      .receive("A", { day: 99, ...edit });
  // prettier-ignore
  const DRAFTED: Case[] = [
    ["Set cost 12 while A is in draft, received today", "100@9", () => drafted(12)],
    ["the same, received on its own date", "100@9", () => two([50, 6], [50, 14]).back("A").type(12).receive("A")],
    ["Set cost 10 on both, then 12 while A is in draft, own date", "100@11", () => two([50, 6], [50, 14]).type(10).back("A").type(12).receive("A")],
    ["Set cost 12 while A is in stock, back and again today", "100@12", () => two([50, 6], [50, 14]).type(12).again("A", { day: 99 })],
    ["the same on its own date", "100@12", () => two([50, 6], [50, 14]).type(12).again("A")],
    ["Set cost 12 while A is in draft, received today, corrected to 7", "100@9.5", () => drafted(12, { cost: 7 })],
    ["Set cost 12 while A is in draft, received today, back and again", "100@9", () => drafted(12).again("A")],
    ["Set cost 10 on both, then 12 while A is in draft: A keeps the 10", "100@11", () => two([50, 6], [50, 14]).type(10).back("A").type(12).receive("A", { day: 99 })],
    ["Set cost 12 while A is in draft, then 8 on both, A back and again", "100@8", () => drafted(12).type(8).again("A", { day: 99 })],
    ["the only bill, Set cost 10 while it is in draft", "50@6", () => new Book().bill("A", 50, 6).back("A").type(10).receive("A", { day: 99 })],
    ["Boxes, one piece, Set cost 11 while A is in draft", "500@10.5", () => boxed().back("A").type(11).receive("A", { day: 99 })],
  ];
  it.each(DRAFTED)("%s: %s", (_name, right, story) => expect(story().now).toBe(right));

  // Ruling of 2026-12-29 on counted pieces: they cost the average of their day while no other cost is known before them.
  const counted = (...of: Line[]) => new Book().bill("A", 0, 0, lines(...of)).count(10);
  const both = () => counted([10, 4], [10, 8]);
  const turned = () => counted([10, 8], [10, 4]);
  const box = (b: Book) => b.answer(2, "box", "box");
  const bills = () => new Book().bill("A", 10, 4).bill("B", 10, 8).count(10);
  const today = { day: 99 };
  const wrong = () => new Book().bill("A", 10, 80);
  const reused = (b = new Book()) => b.bill("A", 10, 4).count(10).back("A").bill("A", 10, 30);
  // prettier-ignore
  const COUNTED: Case[] = [
    ["two lines, 4 and 8, 10 counted up, Boxes of 2 and a box, voided", "20@3", () => box(both()).void("A")],
    ["the same, the lines turned round", "20@3", () => box(turned()).void("A")],
    ["the same, back and again today", "60@3", () => box(both()).again("A", today)],
    ["two lines, 4 and 8, 10 counted up, no box size, voided", "10@6", () => both().void("A")],
    ["no box size, the lines turned round", "10@6", () => turned().void("A")],
    ["no box size, back and again today", "30@6", () => both().again("A", today)],
    ["no box size, voided, then 10 at 10 arrive", "20@8", () => both().void("A").bill("B", 10, 10)],
    ["no box size, 10 at 10 arrive, then voided", "20@8", () => both().bill("B", 10, 10).void("A")],
    ["two bills, both voided after a count", "10@6", () => bills().void("A").void("B")],
    ["4, count, 8, count, both voided: each count its own day", "20@4.6667", () => new Book().bill("A", 10, 4).count(10).bill("B", 10, 8).count(10).void("A").void("B")],
    ["4 voided, count, a 20 bill dated before the count, voided too", "10@4", () => new Book().bill("A", 10, 4).void("A").count(10).bill("B", 10, 20, { day: 2.5 }).void("B")],
    ["30 freight after the count, then voided", "10@9", () => both().charge(30).void("A")],
    ["100 back as 20, Set cost 17.50, back and again", "20@17.5", () => new Book().bill("A", 100, 4.5).again("A", { qty: 20, day: 99 }).type(17.5).again("A")],
    ["counted up 10, then down 4, voided", "6@6", () => both().count(-4).void("A")],
    ["5 sold, 15 returned, Boxes, voided", "20@3", () => box(new Book().bill("A", 0, 0, lines([10, 4], [10, 8])).sell(5).count(15)).void("A")],
    // The page said 6.00 at the first count and 8.00 at the second: that day the 8 bill still stood before both.
    ["two bills, count, first voided, count, second voided", "20@7", () => bills().void("A").count(10).void("B")],
    // The first bill B is deleted and its number given out again. That day the page said 7.00.
    ["count on a day a deleted bill was in stock, its number used again", "30@10.3333", () => new Book().bill("A", 10, 4).bill("B", 10, 10).answer(2, "box", "piece").again("B", today).count(10).back("B").bill("B", 10, 24, { pack: 2 }).void("A")],
    // Each deletion is on record, so a new bill with the number of a deleted one is never read as that one put right.
    ["4, count, deleted, its number to 10 at 30", "20@17", () => reused()],
    ["the same, that one deleted too", "10@4", () => reused().back("A")],
    ["4, count, deleted, its number to 10 at 30, deleted, to 10 at 10", "20@7", () => reused().back("A").bill("A", 10, 10)],
    ["the same, with a count between", "30@10.3333", () => reused().count(10).back("A").bill("A", 10, 10)],
    ["the same, the last one voided", "20@10.5", () => reused().count(10).back("A").bill("A", 10, 10).void("A")],
    ["80 put right to 8, count, deleted, its number to 10 at 10", "20@9", () => wrong().again("A", { cost: 8 }).count(10).back("A").bill("A", 10, 10)],
    ["80, count, put right to 8 with today's date, deleted, its number to 10 at 10", "20@9", () => wrong().count(10).again("A", { cost: 8, ...today }).back("A").bill("A", 10, 10)],
    // A bill put right counts as it last was, also on the day of the count, whatever its date is now.
    ["80 typed for 8, count, put right on its own date, voided", "10@8", () => wrong().count(10).again("A", { cost: 8 }).void("A")],
    ["the same, counted while the bill is in draft", "10@8", () => wrong().back("A").count(10).receive("A", { cost: 8 }).void("A")],
    ["the same, then 10 at 10 arrive", "20@9", () => wrong().count(10).again("A", { cost: 8 }).void("A").bill("B", 10, 10)],
    ["the same with Boxes of 2 and a box", "20@4", () => box(wrong().count(10)).again("A", { cost: 8 }).void("A")],
    ["two lines, 4 and 80, the second put right to 8", "10@6", () => counted([10, 4], [10, 80]).again("A", lines([10, 4], [10, 8])).void("A")],
    ["two lines, 4 and 8, the first put right to 30 pieces", "10@5", () => both().again("A", lines([30, 4], [10, 8])).void("A")],
    ["put right twice, then today's date, voided", "10@8", () => wrong().count(10).again("A", { cost: 9 }).again("A", { cost: 8 }).again("A", today).void("A")],
    ["80 typed for 8, count, put right with today's date", "20@8", () => wrong().count(10).again("A", { cost: 8, ...today })],
    ["the same, voided", "10@8", () => wrong().count(10).again("A", { cost: 8, ...today }).void("A")],
    ["80 and 4, count, 80 put right to 8 with today's date", "30@6", () => counted([10, 80], [10, 4]).again("A", { ...lines([10, 8], [10, 4]), ...today })],
    ["4 and 8, count, the first put right to 30 pieces with today's date", "50@5", () => both().again("A", { ...lines([30, 4], [10, 8]), ...today })],
    ["4 and 8, count, the 8 line taken off with today's date", "20@4", () => both().again("A", { ...lines([10, 4]), ...today })],
    ["4, count, a line at 8 added with today's date", "30@6", () => counted([10, 4]).again("A", { ...lines([10, 4], [10, 8]), ...today })],
    ["8, count, changed to 80, own date, voided", "10@80", () => counted([10, 8]).again("A", { cost: 80 }).void("A")],
    ["the same with today's date", "10@80", () => counted([10, 8]).again("A", { cost: 80, ...today }).void("A")],
    ["80, count, put right to 9, then to 8 with today's date", "20@8", () => wrong().count(10).again("A", { cost: 9 }).again("A", { cost: 8, ...today })],
    // Right before too.
    ["two bills, only the first voided, with boxes", "40@4", () => box(bills()).void("A")],
    ["the same, no box size", "20@8", () => bills().void("A")],
    ["5 typed after the count, voided", "20@5", () => box(both()).type(5).void("A")],
    ["counted on an empty shelf", "10@8", () => new Book().bill("A", 0, 0, lines([10, 4], [10, 8])).void("A").count(10).recompute()],
    ["the same while the bill is in draft, received today", "30@6.6667", () => new Book().bill("A", 0, 0, lines([10, 4], [10, 8])).back("A").count(10).receive("A", today)],
    ["one line, voided", "10@4", () => counted([10, 4]).void("A")],
  ];
  it.each(COUNTED)("%s: %s, and working it out again moves nothing", (_name, right, story) => {
    const b = story();
    expect(b.now).toBe(right);
    expect(b.recompute().now).toBe(right);
  });

  it("bills are looked up only for goods taken back, deletions only for a number whose bill is gone or newer", async () => {
    const asked: string[] = [];
    const reads = async (b: Book, ...bills: number[]) => {
      asked.length = 0;
      const on = (day: number) => new Date(START + day * DAY);
      const table = (rows: unknown[]) => ({
        findMany: (q: unknown) => {
          asked.push(JSON.stringify(q));
          return Promise.resolve(rows);
        },
      });
      const db = {
        vendorBill: table(bills.map((day) => ({ billNumber: "A", createdAt: on(day) }))),
        auditLog: table([
          { createdAt: on(5), meta: { refs: [{ label: "A" }] } },
          { createdAt: on(6), meta: { refs: [] } }, // all financial data cleared
        ]),
      };
      const from = (await withBillDates(db, b.rows)).at(-1)!.billsFrom;
      return [asked.length, from?.map((d) => (+d - START) / DAY)];
    };
    const one = () => new Book().bill("A", 10, 4);
    expect(await reads(one(), 0)).toEqual([0, undefined]);
    expect(await reads(one().back("A"), 0)).toEqual([1, [0]]);
    expect(await reads(one().back("A"))).toEqual([2, [5, 6]]);
    expect(await reads(one().back("A"), 9)).toEqual([2, [9, 5, 6]]);
    expect(asked[1]).toContain('"path":["refs","0","label"],"equals":"A"');
  });

  it("a deletion that isn't on record: the bill of today apart, the older ones read as one", () => {
    const b = new Book();
    b.unlogged = true;
    expect(reused(b).back("A").bill("A", 10, 10).recompute().now).toBe("20@20");
  });

  it.each(READERS)("%s: %s", (_name, right, story) => expect(story().now).toBe(right));

  it("a changed price counts as the line says: 10 (as it was), 10.50, 11, 50, 55, 30 on a line with a box of 5", () => {
    const only = (cost: number) =>
      new Book().bill("A", 50, 10).answer(5, "box", "piece").again("A", { cost }).now;
    const right = ["250@10", "250@2.1", "250@2.2", "250@10", "250@11", "250@6"];
    expect([10, 10.5, 11, 50, 55, 30].map(only)).toEqual(right);
    // Also after a bill that was free, and as pieces where the line says pieces.
    const free = new Book().bill("A", 50, 0).answer(5, "box", "piece");
    expect(free.again("A", { cost: 10 }).now).toBe("250@2");
    const small = new Book().bill("A", 50, 2).answer(2, "box", "piece");
    expect(small.again("A", { qty: 100, cost: 3, pack: 1, stated: true }).now).toBe("100@3");
  });

  it("the list marks a changed price with what a piece counts as, and a Set cost read as the unit put right", () => {
    const marks = (b: Book) => b.recompute().check;
    expect(marks(boxed().again("A"))).toEqual([]);
    expect(marks(boxed().again("A", { cost: 11 }))).toEqual(["2.2"]);
    expect(marks(boxed().again("A", { cost: 11 }).again("A"))).toEqual(["2.2"]);
    expect(marks(boxed().again("A", { cost: 11 }).void("A"))).toEqual([]);
    expect(marks(boxed().again("A", { qty: 250, cost: 2.1, pack: 1, stated: true }))).toEqual([]);
    expect(marks(boxed().type(9).again("A", { cost: 11, day: 99 }))).toEqual([]); // the typed cost holds
    expect(marks(two().answer(5, "box").type(11).void("A"))).toEqual(["set"]);
  });

  it("a cost typed on the product with no row, then Boxes: late goods go on top of it", () => {
    const b = new Book().bill("A", 50, 10).known(10.5).answer(5, "box", "box");
    expect(b.now).toBe("250@2.1");
    expect(b.purchase(250, 1.1, 0.5).now).toBe("500@1.6");
  });

  it("a person who types an answer's or a void's words sets a cost all the same", () => {
    const words = ["Units per box set to 5", "Void of vendor bill X: in today's pieces"];
    for (const note of words)
      expect(new Book().bill("A", 50, 6).type(10, note).purchase(50, 6, 0.5).now).toBe("100@8");
  });

  it("when the story doesn't add up to the counter, or an answer can't be read, today's reading stands", () => {
    const b = two().type(9);
    const rows = (book: Book) => [...book.rows].sort((x, y) => +x.effectiveAt - +y.effectiveAt);
    const opts = { isStandard: false, averageCost: null };
    const bad = (to: unknown): PackIntroRow => ({
      id: "x",
      at: new Date(START + 90 * DAY),
      reading: "box",
      to,
      costAnswer: null,
    });
    for (const answers of [[bad(5)], [bad("5")], [bad(null)]])
      expect(foldStory(rows(b), answers, opts).avg?.toString()).toBe("9");
  });

  it("a STANDARD product keeps its average", () => {
    const b = boxed();
    expect(
      foldStory(b.rows, b.answers, { isStandard: true, averageCost: "3" }).avg?.toString(),
    ).toBe("3");
  });

  it("two lines of one product, 10 and 12, put back and received again, count as 10 and 12 in either order", () => {
    const lines: Line[] = [
      [50, 10],
      [50, 12],
    ];
    for (const again of [lines, [...lines].reverse()]) {
      const b = new Book()
        .bill("A", 0, 0, { lines })
        .answer(5, "box", "piece")
        .again("A", { lines: again });
      expect(b.now).toBe("500@11");
      expect(
        b.rows
          .filter((m) => m.type === MovementType.PURCHASE)
          .slice(-2)
          .map((m) => Number(m.unitCost)),
      ).toEqual(
        again.map(([, cost]) => cost / 5), // the rows keep the bill's own money
      );
    }
  });

  it("a bill received in two parts, before and after Boxes, then voided", () => {
    const b = new Book().bill("A", 20, 10).bill("B", 50, 12).answer(5, "box", "piece");
    expect(b.receive("A", { qty: 30, cost: 50, pack: 5 }).now).toBe("500@11");
    expect(b.void("A").now).toBe("250@12");
  });
});

/**
 * Random stories, told three times: in the live writers' rows read this way, in the same rows read as before (`raw`), and as
 * the papers have it: every bill in today's pieces at the cost its person meant, folded by date. A changed price means what
 * the line says: its case, or a piece. A typed cost holds for the goods in stock, also when their bill comes back later.
 */
function told(seed: number, trace?: string[], flip = false) {
  const typed = <T>(lines: T[]) => (flip ? [...lines].reverse() : lines);
  let n = seed;
  const rnd = () => {
    n = (n + 0x6d2b79f5) | 0;
    let t = Math.imul(n ^ (n >>> 15), 1 | n);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
  const pick = <T>(from: readonly T[]) => from[Math.floor(rnd() * from.length)];
  const size = pick([2, 3, 5, 12]);
  const books = [new Book(), new Book(false, true)];
  /** `out`: from when to when the goods were off stock, their bill back in draft. */
  type Paper = { q: number; c: number; first: number; out: [number, number][] }[];
  type Paid = { lines: Line[]; pack: number; paper: Paper; day: number; live: boolean };
  const bills = new Map<string, Paid>();
  const sets: { c: number; t: number }[] = [];
  const sales: { q: number; t: number }[] = [];
  /** Pieces counted up without a cost, and the bills in stock that day, each as it was last put right since. */
  const counts: { q: number; t: number; of: { b: Paid; was: Paid }[] }[] = [];
  let t = 0;
  const each = (name: string, f: (b: Book, again: boolean) => unknown) => {
    t += 1;
    trace?.push(`${name} -> ${books.map((b) => (f(b, b !== books[0]), b.now)).join(" | ")}`);
    if (!trace) books.forEach((b) => f(b, b !== books[0]));
  };
  // The unit the first bills' costs were really for, and the one the answer said.
  const reading = rnd() < 0.8 ? "box" : "piece";
  const truly: "box" | "piece" = rnd() < 0.5 ? "box" : "piece";
  const said = rnd() < 0.8 ? truly : truly === "box" ? "piece" : "box";
  const packs = reading === "box" ? size : 1;
  let [inPieces, inCost] = [packs, truly === "box" ? size : 1];
  const right = (
    of: Iterable<Paid> = bills.values(),
    until = Infinity,
  ): ReturnType<typeof foldLedger> => {
    // `top`: when a cost was last typed that is dated after these goods and isn't for them: they come on top of it.
    const rows: (FoldRow & { at: number; rec: number; top?: number })[] = [];
    const row = (
      type: MovementType,
      quantity: number,
      unitCost: number | null,
      day: number,
      rec: number,
      top?: number,
    ) =>
      rows.push({
        type,
        quantity,
        unitCost,
        costValue: null,
        reference: null,
        at: day,
        rec,
        top,
      } as never);
    for (const b of of)
      if (b.live)
        for (const l of typed(b.paper)) {
          // A typed cost holds for the goods that were there, also when their bill comes back with a later date.
          const there = (s: { t: number }) =>
            s.t > l.first && !l.out.some(([from, to]) => s.t > from && s.t < to);
          const top = sets.filter((s) => s.t > b.day && !there(s)).pop()?.t;
          const held = sets.filter((s) => there(s) && s.t < (top ?? b.day)).pop();
          row(MovementType.PURCHASE, l.q, held?.c ?? l.c, b.day, l.first, top);
        }
    const before = (x: { t: number }) => x.t < until;
    sets.filter(before).forEach((s) => row(MovementType.COST_BASIS, 0, s.c, s.t, s.t));
    sales.filter(before).forEach((s) => row(MovementType.SALE, -s.q, null, s.t, s.t));
    counts.filter(before).forEach((c) => row(MovementType.ADJUSTMENT, c.q, null, c.t, c.t));
    rows.sort((x, y) => x.at - y.at || x.rec - y.rec);
    // A typed cost holds for the goods that were there; goods booked later come on top.
    const order = rows.flatMap((m) =>
      m.type === MovementType.COST_BASIS
        ? [m, ...rows.filter((g) => g.top === m.at)]
        : m.top != null
          ? []
          : [m],
    );
    // While nothing before them gives a cost, counted pieces keep the average of their day.
    const first = order.findIndex((m) => m.unitCost != null);
    const early = first < 0 ? order : order.slice(0, first);
    for (const m of early) {
      const c = counts.find((x) => m.type === MovementType.ADJUSTMENT && x.t === m.at);
      const day =
        c &&
        right(
          c.of.map((o) => o.was),
          c.t,
        ).avg;
      if (day) Object.assign(m, { unitCost: day, avgCostAfter: day });
    }
    return foldLedger(order, { isStandard: false, averageCost: null });
  };
  const price = () => pick([1, 2, 4, 5, 6, 10, 12, 20, 24]);
  const buy = (no: string, day = t + 1) => {
    const c = price();
    // Two lines of one product, often apart by exactly the box size.
    const lines: Line[] = [[10 * pick([1, 5, 9]), c]];
    if (rnd() < 0.35)
      lines.push([
        10 * pick([1, 5]),
        pick([c * size, c / size, price()].map((x) => Number(r4(x)))),
      ]);
    if (rnd() < 0.5) lines.reverse();
    const pack = inPieces === 1 && inCost === 1 && t > 3 && rnd() < 0.5 ? size : 1;
    const paper = lines.map(([q, x]) => ({
      q: q * inPieces * pack,
      c: x / (inCost * pack),
      first: t + 1,
      out: [],
    }));
    bills.set(no, { lines, pack, paper, day, live: true });
    each(`${no} ${JSON.stringify(lines)} x${pack} @${day}`, (b) =>
      b.bill(no, 0, 0, { lines: typed(lines), pack, day }),
    );
  };
  const avg = () => right().avg;
  /** Only while goods are on the shelf: an empty one shows what the last undo left, on master as here. */
  const count = () => {
    const now = right();
    if (!now.avg?.gt(0) || now.stock.lte(0)) return;
    const q = 10 * pick([1, 3]);
    each(`count ${q}`, (b) => b.count(q));
    const there = [...bills.values()].filter((b) => b.live);
    counts.push({
      q: q * inPieces,
      t,
      of: there.map((b) => ({ b, was: { ...b, paper: [...b.paper] } })),
    });
  };
  buy("A");
  if (rnd() < 0.7) buy("B");
  if (rnd() < 0.2) count();
  const setCost = () => {
    const now = avg();
    if (!now?.gt(0)) return;
    // PROVOKE: new prices that are by chance the other unit's figure (rule 5 reads those as the unit put right).
    const more = process.env.PROVOKE ? [now.mul(size), now.div(size)] : [];
    const c = pick([now, ...more, dec(price())]).toDecimalPlaces(pick([2, 4]));
    if (!c.gt(0)) return;
    each(`set ${c}`, (b) => b.type(Number(c)));
    sets.push({ c: Number(c), t });
  };
  if (rnd() < 0.3) {
    [inPieces, inCost] = [1, 1]; // still in the terms of that day
    const before = [...bills.values()].map((b) => b.paper);
    for (const b of bills.values())
      b.paper = b.lines.map(([q, c]) => ({ q, c, first: 0, out: [] }));
    setCost();
    [...bills.values()].forEach((b, i) => (b.paper = before[i]));
    for (const s of sets) s.c /= truly === "box" ? size : 1;
  }
  [inPieces, inCost] = [1, 1];
  if (reading === "piece" && said === "piece") return null; // changes nothing
  each(`${reading} of ${size}, for a ${said} (truly ${truly})`, (b) =>
    b.answer(size, reading, said),
  );
  if (said !== truly) {
    const c = avg()!.toDecimalPlaces(pick([2, 4]));
    if (!c.gt(0)) return null;
    each(`set right ${c}`, (b) => b.type(Number(c)));
    if (!same(c, avg()!)) return null; // cents that aren't the average: a new price
  }
  const old = new Set(bills.keys());
  for (let i = 0; i < 2 + Math.floor(rnd() * 4); i++) {
    const live = [...bills].filter(([, b]) => b.live).map(([no]) => no);
    const no = pick(live);
    const kind = pick(["void", "again", "again", "again", "sell", "buy", "set", "reuse", "count"]);
    if (kind === "buy") buy(`N${i}`, rnd() < 0.5 ? t + 1 : 0.5 + Math.floor(rnd() * t));
    else if (kind === "set") setCost();
    else if (kind === "count") count();
    else if (kind === "sell") {
      const q = 10 * pick([1, 5, 20]);
      each(`sell ${q}`, (b) => b.sell(q));
      sales.push({ q, t });
    } else if (no && kind === "void") {
      each(`void ${no}`, (b) => b.void(no));
      bills.get(no)!.live = false;
    } else if (no && kind === "reuse") {
      each(`back ${no}`, (b) => b.back(no));
      bills.delete(no);
      old.delete(no);
      buy(no);
    } else if (no) {
      const b = bills.get(no)!;
      const pack = old.has(no) ? packs : 1;
      const day = rnd() < 0.4 ? 99 : b.day;
      each(`back ${no}`, (book) => book.back(no));
      b.live = false;
      const from = t;
      if (rnd() < 0.4) setCost();
      if (rnd() < 0.2) count();
      b.live = true;
      let lines = b.lines.map(([q, c]): Line => [q, c]);
      if (rnd() < 0.4) {
        const at = Math.floor(rnd() * lines.length);
        const c = Number(
          r4(pick([lines[at][1] * 1.1, lines[at][1] * 1.4, lines[at][1] * size, price()])),
        );
        // A changed price is for what the line says: its case, or a piece.
        if (c !== lines[at][1])
          b.paper[at] = { ...b.paper[at], c: c / (old.has(no) ? pack : b.pack) };
        lines[at][1] = c;
      }
      if (rnd() < 0.4 && lines.length > 1) {
        lines = [...lines].reverse();
        b.paper = [...b.paper].reverse();
      }
      b.lines = lines;
      each(`again ${no} ${JSON.stringify(lines)} x${pack} day ${day}`, (book) =>
        book.receive(no, { lines: typed(lines), day }),
      );
      b.paper = b.paper.map((l) => ({ ...l, out: [...l.out, [from, t]] }));
      if (day === 99) b.day = t;
      for (const c of counts)
        for (const o of c.of) if (o.b === b) o.was = { ...b, day: o.was.day, paper: [...b.paper] };
    }
  }
  const { stock, avg: cost } = right();
  return { mine: books[0], master: books[1], stock, cost, isRight: said === truly };
}

it("random stories: never further from the papers than before W-3458, and the order of a bill's lines never matters", () => {
  const further: number[] = [];
  const turned: number[] = [];
  const count = {
    stories: 0,
    wrong: 0,
    wrongAsBefore: 0,
    wrongBefore: 0,
    chance: 0,
    chanceFurther: 0,
  };
  for (let seed = 1; seed <= Number(process.env.STORIES ?? 1500); seed++) {
    const x = told(seed);
    if (!x?.cost || !x.mine.avg || !x.master.avg || x.stock.lte(0)) continue;
    expect(`${seed}: ${x.mine.stock}`).toBe(`${seed}: ${x.stock}`);
    const apart = (a: Prisma.Decimal, b: Prisma.Decimal) =>
      a.sub(b).abs().gt(b.mul(0.001).add(0.0005));
    const off = (b: Book) => (apart(b.avg!, x.cost!) ? b.avg!.sub(x.cost!).abs() : dec(0));
    // A new price that is by chance the other unit's figure: rule 5 reads it as the unit put right (the list marks it).
    // A wrong answer has one such mark that is no chance.
    if (x.mine.check.filter((c) => c === "set").length > (x.isRight ? 0 : 1)) {
      count.chance += 1;
      if (off(x.mine).gt(off(x.master))) count.chanceFurther += 1;
      if (!process.env.PROVOKE) continue;
    }
    count.stories += 1;
    if (!off(x.master).isZero()) count.wrongBefore += 1;
    if (!off(x.mine).isZero()) {
      count.wrong += 1;
      if (!apart(x.mine.avg, x.master.avg)) count.wrongAsBefore += 1;
    }
    // Only where the papers agree: below zero, the last goods in set the cost.
    const other = told(seed, undefined, true)!;
    if (!apart(other.cost!, x.cost) && apart(other.mine.avg!, x.mine.avg)) turned.push(seed);
    const isWrong = process.env.WRONG && !off(x.mine).isZero();
    const isFurther = off(x.mine).gt(off(x.master)) && apart(x.mine.avg, x.master.avg);
    if (isWrong || isFurther) further.push(seed);
  }
  if (process.env.STORIES) {
    console.log(count, further.length, turned.length);
    for (const seed of [...turned.slice(0, 6), ...further.slice(0, 6)]) {
      const lines: string[] = [];
      const x = told(seed, lines)!;
      console.log([seed, ...lines, `right ${x.stock}@${x.cost}`].join("\n  "));
    }
  }
  expect([further, turned]).toEqual([[], []]);
});

/** Every file that writes a COST_BASIS row, and whether the row is a figure somebody gave or a restatement of the average. */
const WRITERS: Record<string, "fact" | "restatement" | "both"> = {
  "inventory/b562-repair/d2-reconstruct.ts": "fact",
  "inventory/b562-repair/d2-repair.ts": "fact",
  "inventory/inventory.service.ts": "both", // Set cost, and the replay's own correction (skipped by isReplayCorrection)
  "inventory/unit-repair/unit-repair.ts": "fact",
  "products/pack-intro-apply.ts": "restatement",
  "products/pack-intro-undo.ts": "restatement",
};
it("every writer of a COST_BASIS row is known to the story: a new one says fact or restatement here", () => {
  const src = path.join(__dirname, "..");
  const files = (dir: string): string[] =>
    fs
      .readdirSync(dir, { withFileTypes: true })
      .flatMap((e) => (e.isDirectory() ? files(path.join(dir, e.name)) : [path.join(dir, e.name)]));
  const found = files(src)
    .filter((f) => f.endsWith(".ts") && !f.endsWith("spec.ts"))
    .filter((f) => /\btype: MovementType\.COST_BASIS,/.test(fs.readFileSync(f, "utf8")))
    .map((f) => path.relative(src, f).replace(/\\/g, "/"));
  expect(found.sort()).toEqual(Object.keys(WRITERS).sort());
});
