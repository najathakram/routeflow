/**
 * W-3478 rule 6: the payments of one invoice, planned together. First the cases by name, then 3,000 small random files
 * against the truth found by trying everything. The upload below does what the importer does with the plan, with the real
 * ImportRun for the answers; the importer itself, on a real database, is in import-questions.w3478.db.spec.ts.
 */
import { confirmedBalance } from "../invoices/invoice-balance-classify";
import {
  paymentRefKey,
  planPayments,
  type PlanPayment,
  type PlanRow,
  type RowPlan,
} from "./import-payment-plan";
import { ImportRun } from "./import-questions";

type Pay = PlanPayment & { amount: number; status: string };
type Row = Pick<PlanRow, "amount" | "method" | "createdAt" | "ref" | "id" | "other">;
type World = { total: number; here: Pay[]; rows: Row[]; zone?: string };
type Answers = Record<string, string>;
type Sent = {
  plan: RowPlan<Pay>[];
  asked: string[];
  /** The value the page sends back for "Another payment", by question. */
  another: Answers;
  wrote: number;
  file: string;
};

const day = (n: number) => new Date(Date.UTC(2026, 8, n));
const SEP15 = day(15);
let made = 0;
/** Recorded on a screen, on its day. */
const h = (reference: string | null, over: Partial<Pay> = {}): Pay => ({
  id: `pay-${++made}`,
  amount: 50,
  method: "CHECK",
  reference,
  notes: null,
  createdAt: SEP15,
  paidAt: SEP15,
  recordedVia: "STAFF",
  status: "PAID",
  ...over,
});
/** Written by an import: the file's day is in createdAt, the moment of the import in paidAt. */
const i = (ref: string | null, over: Partial<Pay> = {}, id = ""): Pay =>
  h(id || ref, { notes: ref === id ? null : ref, paidAt: day(46), recordedVia: "IMPORT", ...over });
const row = (ref = "", over: Partial<Row> = {}): Row => ({
  amount: 50,
  method: "CHECK",
  createdAt: SEP15,
  ref: ref || null,
  id: "",
  other: false,
  ...over,
});
const OTHER = { other: true };
const paid = (w: World) =>
  w.here.reduce((s, p) => s + (p.status === "VOID" ? 0 : Number(p.amount)), 0);

/** One upload: plan once, then write the new rows that nobody has a question about. */
function upload(w: World, answers?: object, rows = w.rows): Sent {
  const run = new ImportRun(
    Buffer.from(JSON.stringify(rows)),
    [],
    "qa-plan",
    answers && JSON.stringify(answers),
  );
  const here = w.here.filter((p) => p.status !== "VOID");
  const keys = rows.map((_, k) => [`payer:${k + 1}`, `payment:${k + 1}`]);
  const settled = keys.map((k) => run.leavesOut(...k));
  const plan = planPayments(
    confirmedBalance(w.total, here as never),
    here,
    rows.map((r, k) => ({
      ...r,
      settled: settled[k],
      payer: run.chosen(keys[k][0]),
      payment: run.chosen(keys[k][1]),
    })),
    w.zone ?? null,
  );
  let wrote = 0;
  const another: Answers = {};
  plan.forEach((p, k) => {
    if (settled[k] || p.is === "same" || p.is === "twice") return;
    const r = rows[k];
    const payer = r.other ? run.ask(keys[k][0], "", { invoice: "", skip: "" }) : "invoice";
    if (p.is === "ask" && payer !== "skip")
      run.ask(keys[k][1], "", { same: "", [(another[keys[k][1]] = `another:${p.known}`)]: "" });
    if (p.is !== "new" || payer !== "invoice") return;
    w.here.push(i(r.ref, { amount: r.amount, method: r.method, createdAt: r.createdAt }, r.id));
    wrote++;
  });
  const asked = run.result.questions.map((q) => q.key);
  return { plan, asked, another, wrote, file: run.result.file };
}

/** "Finish import" as the page sends it: every open question with its choice or "", and all earlier answers. */
class Page {
  last!: Sent;
  private earlier: Answers = {};
  constructor(readonly w: World) {}
  send(): Sent {
    this.earlier = {};
    return (this.last = upload(this.w));
  }
  press(choose: Answers, again = true): Sent[] {
    const value = (k: string) => (choose[k] === "another" ? this.last.another[k] : choose[k]);
    const choices = Object.fromEntries(this.last.asked.map((k) => [k, value(k) ?? ""]));
    const answered = Object.entries(choices).filter(([, v]) => v);
    this.earlier = { ...this.earlier, ...Object.fromEntries(answered) };
    const answers = { file: this.last.file, choices, earlier: this.earlier };
    return Array.from({ length: again ? 2 : 1 }, () => (this.last = upload(this.w, answers)));
  }
}

type Step = "send" | Answers | ((w: World) => void);
/** What is here, the file, what the person does, and the truth: questions after each step, and the sum at the end. */
type Case = [string, Pay[], Row[], Step[], number[], number, Over?];
/** `first`: what the first upload says about each row. */
type Over = { total?: number; zone?: string; first?: string };
const one = (payment: string) => ({ "payment:1": payment });
const both = (a: string, b: string) => ({ "payment:1": a, "payment:2": b });
const voidAll = (w: World) => w.here.forEach((p) => (p.status = "VOID"));
const OCT16 = day(46);
const NY = { zone: "America/New_York" };
// rows 88, 77 and 77 with a payment ID; an import's payment of the day after, and one by hand that was typed later
const b1Here = [i(null, { createdAt: day(16) }), h(null, { createdAt: day(20) })];
const b1Rows = [row("88", { createdAt: day(16) }), row("77"), row("77", { id: "Z2" })];
const colleague77 = (w: World) => void w.here.push(h("77"));
const rest = (two: string, three: string) => ({ "payment:2": two, "payment:3": three });
const ninePm = new Date("2026-09-16T01:00:00Z"); // Sep 15, 9 pm in New York

const CASES: Case[] = [
  // the lead's cases; every press is sent twice
  [
    "A1 1042 by hand; 77 and a blank one: both asked; 77 same, the other another",
    [h("1042")],
    [row("77"), row()],
    ["send", both("same", "another")],
    [2, 0],
    100,
  ],
  [
    "A1 only 77 is answered same: the other stays asked; then another",
    [h("1042")],
    [row("77"), row()],
    ["send", one("same"), { "payment:2": "another" }],
    [2, 1, 0],
    100,
  ],
  [
    "A1b 77 by hand; 77 of another customer and a blank one: no payment question",
    [h("77")],
    [row("77", OTHER), row()],
    ["send"],
    [0],
    100,
  ],
  [
    "A2 88 twice: same and another",
    [h("1042")],
    [row("88"), row("88")],
    ["send", both("same", "another")],
    [2, 0],
    100,
  ],
  [
    "A2 the second row is answered in a later press",
    [h("1042")],
    [row("88"), row("88")],
    ["send", one("same"), { "payment:2": "another" }],
    [2, 1, 0],
    100,
  ],
  [
    "A4 77 by hand, typed later for Sep 15: already here",
    [h("77", { createdAt: day(30) })],
    [row("77")],
    ["send"],
    [0],
    50,
  ],
  [
    "A4 1042 typed Sep 15 but dated Aug 1: asked; same",
    [h("1042", { paidAt: day(-30) })],
    [row("1042")],
    ["send", one("same")],
    [1, 0],
    50,
  ],
  [
    "A an old import of no known origin, 77, paid date the day of that import; 88 of that day",
    [i("77", { recordedVia: null, createdAt: day(1), paidAt: SEP15 })],
    [row("88")],
    ["send"],
    [0],
    100,
  ],
  [
    "A no known origin, only the paid date fits, no number: asked; another",
    [h(null, { recordedVia: null, createdAt: day(1) })],
    [row()],
    ["send", one("another")],
    [1, 0],
    100,
  ],
  [
    "A 77 imported of Sep 10; 88 of Sep 15",
    [i("77", { createdAt: day(10) })],
    [row("88")],
    ["send"],
    [0],
    100,
  ],
  [
    "A Other and Check, one check by hand",
    [h(null)],
    [row("", { method: "OTHER" }), row()],
    ["send"],
    [0],
    100,
  ],
  [
    "A Other, and a credit memo is here",
    [h(null, { method: "CREDIT_NOTE" })],
    [row("", { method: "OTHER" })],
    ["send"],
    [0],
    100,
  ],
  [
    "B1 77 of Sep 10 imported on the day of the new 88",
    [i("77", { createdAt: day(10), paidAt: SEP15 })],
    [row("88")],
    ["send"],
    [0],
    100,
  ],
  [
    "B1 typed at 9 pm in New York",
    [h("1042", { createdAt: ninePm, paidAt: ninePm })],
    [row("1042")],
    ["send"],
    [0],
    50,
    NY,
  ],
  [
    "B2 a card by hand, and the file says Other: asked; same",
    [h(null, { method: "CREDIT_CARD" })],
    [row("", { method: "OTHER" })],
    ["send", one("same")],
    [1, 0],
    50,
  ],
  [
    "B2 a bank transfer, and the file says Other: another; the file again",
    [h(null, { method: "ACH" })],
    [row("", { method: "OTHER" })],
    ["send", one("another"), "send"],
    [1, 0, 0],
    100,
  ],
  [
    "B3 77 is the same and 88 stays open",
    [h("1042")],
    [row("77"), row("88")],
    ["send", one("same")],
    [2, 1],
    50,
  ],
  [
    "B3 and 6a: 77 same, an equal row of another customer, 88 open",
    [h("1042")],
    [row("77"), row("", OTHER), row("88")],
    ["send", one("same")],
    [4, 3],
    50,
    { total: 100 },
  ],
  [
    "B3 then the other two are another payment",
    [h("1042")],
    [row("77"), row("", OTHER), row("88")],
    ["send", one("same"), { "payer:2": "invoice", "payment:2": "another", "payment:3": "another" }],
    [4, 3, 0],
    150,
  ],
  [
    "B4 1042 is voided, then same: nothing is written",
    [h("1042")],
    [row("77")],
    ["send", voidAll, one("same")],
    [1, 0],
    0,
  ],
  [
    "B3 a colleague records 77 in between, then another: asked once more; same",
    [h("1042")],
    [row("77")],
    ["send", (w) => w.here.push(h("77")), one("another"), one("same")],
    [1, 1, 0],
    100,
  ],
  [
    "77 dated Aug 20 with check date Sep 15",
    [h("77", { createdAt: day(-11), paidAt: day(-11), checkDate: SEP15 })],
    [row("77")],
    ["send"],
    [0],
    50,
  ],
  [
    "1042 by hand of Aug 10: the same number far apart is asked; same",
    [h("1042", { createdAt: day(-21), paidAt: day(-21) })],
    [row("1042")],
    ["send", one("same")],
    [1, 0],
    50,
  ],
  [
    "1042 imported of Aug 10: no question",
    [i("1042", { createdAt: day(-21) })],
    [row("1042")],
    ["send"],
    [0],
    100,
  ],
  [
    "REG-B99: no paid date and no origin; two equal rows",
    [h(null, { paidAt: undefined, recordedVia: undefined })],
    [row(), row()],
    ["send"],
    [0],
    100,
  ],
  [
    "REG-B99: a new source ID against an old one",
    [h("P-1", { paidAt: undefined, recordedVia: undefined })],
    [row("", { id: "P-2" })],
    ["send"],
    [0],
    100,
  ],
  [
    "no number, one day apart: asked; another; the file again",
    [h(null, { createdAt: day(14), paidAt: day(14) })],
    [row()],
    ["send", one("another"), "send"],
    [1, 0, 0],
    100,
  ],
  [
    "no number, typed a week later: 77 is asked",
    [h(null, { createdAt: day(22) })],
    [row("77")],
    ["send"],
    [1],
    50,
  ],
  ["no number, typed that day: 77 is already here", [h(null)], [row("77")], ["send"], [0], 50],
  [
    "one source ID twice in a file",
    [],
    [row("1", { id: "P-1" }), row("1", { id: "P-1" })],
    ["send"],
    [0],
    50,
  ],
  // the builder's cases
  [
    "a second check of the same day, still owed",
    [i("1")],
    [row("1"), row("2")],
    ["send"],
    [0],
    100,
  ],
  [
    "a second check the invoice no longer owes: asked",
    [i("1", { amount: 150 })],
    [row("2", { amount: 150 })],
    ["send"],
    [1],
    150,
  ],
  ["the same number with check and zeros", [h("Check #01042")], [row("1042")], ["send"], [0], 50],
  [
    "another number by hand: another; the file again",
    [h("1042")],
    [row("77")],
    ["send", one("another"), "send"],
    [1, 0, 0],
    100,
  ],
  [
    "a blank row takes the blank payment, 9 is asked about 7",
    [h(null), h("7")],
    [row(), row("9")],
    ["send", { "payment:2": "another" }],
    [1, 0],
    150,
  ],
  [
    "another customer and maybe the same payment: two questions",
    [h("1042")],
    [row("77", OTHER)],
    ["send"],
    [2],
    50,
  ],
  [
    "two questions, the customer first",
    [h("1042")],
    [row("77", OTHER)],
    ["send", { "payer:1": "invoice" }, one("another")],
    [2, 1, 0],
    100,
  ],
  [
    "two questions, the payment first",
    [h("1042")],
    [row("77", OTHER)],
    ["send", one("another"), { "payer:1": "invoice" }],
    [2, 1, 0],
    100,
  ],
  [
    "a number spoiled by a spreadsheet: asked; another",
    [i("123456789012345")],
    [row("1.23457E+14")],
    ["send", one("another")],
    [1, 0],
    100,
  ],
  [
    "a source ID, recorded by hand before: asked",
    [h("1042")],
    [row("77", { id: "P-1" })],
    ["send"],
    [1],
    50,
  ],
  [
    "two source IDs on one day",
    [i("1", {}, "P-1")],
    [row("1", { id: "P-1" }), row("2", { id: "P-2" })],
    ["send"],
    [0],
    100,
  ],
  [
    "an earlier row is the payment here; the other one keeps both questions",
    [h("1042")],
    [row("77"), row("88", OTHER)],
    ["send", one("same"), { "payer:2": "invoice" }, { "payment:2": "another" }],
    [3, 2, 1, 0],
    100,
  ],
  [
    "1042 is another row's: the blank row has no question",
    [h("1042")],
    [row(), row("1042"), row("5", { amount: 20, ...OTHER })],
    ["send", { "payer:3": "invoice" }],
    [1, 0],
    120,
  ],
  [
    "two payments by hand fit 77; the same one",
    [h("1042"), h("77 Bob")],
    [row("77")],
    ["send", one("same")],
    [1, 0],
    100,
  ],
  [
    "1042 is another row's: 77 is asked about the other payment",
    [h("1042"), h("77 Bob")],
    [row("77"), row("1042")],
    ["send", one("same")],
    [1, 0],
    100,
  ],
  [
    "two equal rows, one of another customer: both recorded; the file again",
    [],
    [row("", OTHER), row()],
    ["send", { "payer:1": "invoice" }, "send"],
    [1, 0, 0],
    100,
  ],
  [
    "two equal rows of another customer, the last one first",
    [],
    [row("", OTHER), row("", OTHER)],
    ["send", { "payer:2": "invoice" }, { "payer:1": "invoice" }],
    [2, 1, 0],
    100,
  ],
  [
    "three equal rows, one left out and one recorded; the file again",
    [],
    [row("", OTHER), row("", OTHER), row()],
    ["send", { "payer:1": "skip", "payer:2": "invoice" }, "send"],
    [2, 0, 1],
    100,
  ],
  [
    "two rows are both the one payment here",
    [h("1042")],
    [row("77"), row("88")],
    ["send", both("same", "same")],
    [2, 0],
    50,
  ],
  [
    "two payments here and two rows that are the same",
    [h("1042"), h("1043")],
    [row("77"), row("88")],
    ["send", both("same", "same")],
    [2, 0],
    100,
  ],
  [
    "the first is another and the second the same",
    [h("1042")],
    [row("77"), row("88")],
    ["send", both("another", "same")],
    [2, 0],
    100,
  ],
  [
    "a new row of the day of an import",
    [i(null)],
    [row("", { createdAt: OCT16 })],
    ["send"],
    [0],
    100,
  ],
  [
    "two blank checks, one typed later, one blank row: already here",
    [h(null, { createdAt: day(30) }), h(null)],
    [row()],
    ["send"],
    [0],
    100,
  ],
  [
    "three blank checks and two blank rows: already here",
    [h(null), h(null), h(null)],
    [row(), row()],
    ["send"],
    [0],
    150,
  ],
  [
    "a credit card by hand and Other, the same number: asked",
    [h("1042", { method: "CREDIT_CARD" })],
    [row("1042", { method: "OTHER" })],
    ["send"],
    [1],
    50,
  ],
  [
    "a check typed today for an earlier day, and a check of today: asked",
    [h(null, { createdAt: OCT16 })],
    [row("", { createdAt: OCT16 })],
    ["send"],
    [1],
    50,
  ],
  // round 7: the order changes nothing, and an answer counts for the payments its question knew
  [
    "A1 two by hand, one typed later; two blank rows, one of that day: the second asked; another",
    [h(null), h(null, { createdAt: day(22) })],
    [row(), row("", { createdAt: day(22) })],
    ["send", { "payment:2": "another" }],
    [1, 0],
    150,
    { total: 1000, first: "same ask" },
  ],
  [
    "A2 one by hand and one imported with ID Z9; a blank row, and one with ID Z1: asked; same",
    [h(null), i(null, {}, "Z9")],
    [row(), row("", { id: "Z1" })],
    ["send", { "payment:2": "same" }],
    [1, 0],
    100,
    { total: 1000, first: "same ask" },
  ],
  [
    "B1 a colleague records 77 in between: the old answer doesn't count for it; both the same",
    b1Here,
    b1Rows,
    ["send", one("same"), colleague77, { "payment:3": "another" }, rest("same", "same")],
    [3, 2, 2, 0],
    150,
    { total: 1000, first: "ask ask ask" },
  ],
  [
    "B2 and the third row is another payment, also than 77",
    b1Here,
    b1Rows,
    ["send", one("same"), colleague77, { "payment:3": "another" }, rest("same", "another")],
    [3, 2, 2, 0],
    200,
    { total: 1000, first: "ask ask ask" },
  ],
  ...[
    [row("1042"), row("77", { id: "Z1" })],
    [row("77", { id: "Z1" }), row("1042")],
  ].map((rows, k): Case => [
    `77 by hand and an import with ID Z1: the row with that ID, number ${2 - k} in the file, holds it, and 1042 is written`,
    [h("77"), i(null, {}, "Z1")],
    rows,
    ["send", "send"],
    [0, 0],
    150,
    { first: k ? "same new" : "new same" },
  ]),
  // round 8: the source's ID is certain
  [
    "another ID and the same number, here of no known origin: another payment",
    [i("77", { recordedVia: null }, "P-1")],
    [row("77", { id: "P-2" })],
    ["send", "send"],
    [0, 0],
    100,
    { first: "new" },
  ],
  ...(
    [
      ["an old import", { recordedVia: null }, "P-2"],
      ["an import, and the second row without an ID", {}, ""],
    ] as const
  ).flatMap(([name, over, id]) =>
    [false, true].map((turn): Case => {
      const rows = [row("Zelle", { id: "P-1" }), row("Zelle", { id, createdAt: day(16) })];
      return [
        `Zelle by hand of Sep 14 and P-1 as ${name}: P-1 stays its row's${turn ? "; the rows turned round" : ""}`,
        [i("Zelle", over, "P-1"), h("Zelle", { createdAt: day(14), paidAt: day(14) })],
        turn ? rows.reverse() : rows,
        ["send", "send"],
        [0, 0],
        150,
        { first: turn ? "new same" : "same new" },
      ];
    }),
  ),
  [
    "Ca two by hand, one typed today, and one blank row: already here",
    [h(null, { createdAt: OCT16 }), h(null)],
    [row()],
    ["send"],
    [0],
    100,
    { total: 1000, first: "same" },
  ],
  [
    "Cb three by hand and two blank rows: already here",
    [h(null), h(null), h(null)],
    [row(), row()],
    ["send"],
    [0],
    150,
    { total: 1000, first: "same same" },
  ],
  ...(["same", "another"] as const).flatMap((say): Case[] => [
    [
      `Cc 1042 by hand, typed a week later, and a blank row: asked; ${say}`,
      [h("1042", { createdAt: day(22) })],
      [row()],
      ["send", one(say)],
      [1, 0],
      say === "same" ? 50 : 100,
      { total: 1000, first: "ask" },
    ],
  ]),
  [
    "Cd typed today for Sep 15, and a blank row of today: asked; another",
    [h(null, { createdAt: OCT16 })],
    [row("", { createdAt: OCT16 })],
    ["send", one("another")],
    [1, 0],
    100,
    { total: 1000, first: "ask" },
  ],
];

describe("planPayments: the cases", () => {
  // every case with the payments as they stand, and the other way round
  const turned = CASES.filter(([, here]) => here.length > 1).map(([name, here, ...more]): Case => [
    `${name}; turned round`,
    [...here].reverse(),
    ...more,
  ]);
  it.each([...CASES, ...turned])("%s", (_name, here, rows, steps, asked, sum, over = {}) => {
    const { first: kinds, ...world } = over;
    const page = new Page({ total: 200, here: here.map((p) => ({ ...p })), rows, ...world });
    const got: number[] = [];
    for (const step of steps) {
      if (typeof step === "function") step(page.w);
      else if (step === "send") {
        got.push(page.send().asked.length);
        if (kinds && got.length === 1)
          expect(page.last.plan.map((p) => p.is).join(" ")).toBe(kinds);
      } else {
        const [first, again] = page.press(step);
        expect([again.wrote, again.asked]).toEqual([0, first.asked]);
        got.push(first.asked.length);
      }
    }
    expect({ asked: got, paid: paid(page.w) }).toEqual({ asked, paid: sum });
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// The random files. `may` says again, in its own words, what one row can be to one payment; the rest is trying everything.

type May = "id" | "exact" | "near" | "loose" | "ask" | "over";
const SURE = ["id", "exact", "near"];
const nearBy = (a: Date | null | undefined, b: Date) =>
  a ? Math.round(Math.abs(a.getTime() - b.getTime()) / 86_400_000) : Infinity;

function may(r: Row, p: Pay): May | null {
  const hand = p.recordedVia === "STAFF";
  const imported = p.recordedVia === "IMPORT";
  if (r.id && r.id === p.reference) return "id";
  if (p.amount !== r.amount || p.method === "CREDIT_NOTE") return null;
  const numbers = [imported ? null : p.reference, hand ? null : p.notes]
    .map(paymentRefKey)
    .filter(Boolean);
  const mine = paymentRefKey(r.ref);
  const equal = !!mine && numbers.includes(mine);
  const differ = !!mine && numbers.length > 0 && !equal;
  const withId =
    p.reference !== p.notes &&
    (imported || (!hand && (!equal || paymentRefKey(p.reference) !== mine)));
  if (r.id && withId) return null;
  const own = hand
    ? Math.min(nearBy(p.paidAt ?? p.createdAt, r.createdAt), nearBy(p.checkDate, r.createdAt))
    : nearBy(p.createdAt, r.createdAt);
  const anyDay = Math.min(nearBy(p.createdAt, r.createdAt), nearBy(p.paidAt, r.createdAt));
  if (p.method !== r.method)
    return r.method === "OTHER" &&
      !imported &&
      !differ &&
      own <= 1 &&
      (equal || p.method === "CREDIT_CARD")
      ? "ask"
      : null;
  if (own > 1) {
    if (imported || differ) return null;
    return anyDay <= 1 || (equal && /\d/.test(mine)) ? "ask" : null;
  }
  if (equal) return own ? "near" : "exact";
  if (differ) return imported ? "over" : "ask";
  if (r.id || own) return "ask";
  if (!mine && !numbers.length) return "exact";
  return nearBy(p.createdAt, r.createdAt) <= 1 ? "loose" : "ask";
}

/** Every way to give each of the rows `who` one payment of its own, or none. */
function* ways(
  who: number[],
  of: (k: number) => number[],
  used: number[] = [],
): Generator<number[]> {
  if (!who.length) return void (yield []);
  const [k, ...rest] = who;
  for (const j of [-1, ...of(k).filter((x) => !used.includes(x))])
    for (const more of ways(rest, of, j < 0 ? used : [...used, j])) yield [j, ...more];
}
const most = (who: number[], of: (k: number) => number[]) =>
  Math.max(...[...ways(who, of)].map((w) => w.filter((j) => j >= 0).length));

/** What the first upload must say, by trying everything. Returns the payments each asked row may be. */
function judge(w: World, here: Pay[], first: Sent): Map<number, number[]> {
  const { plan } = first;
  const all = w.rows.map((_, k) => k);
  const twice = all.filter(
    (k) => w.rows[k].id && all.some((o) => o < k && w.rows[o].id === w.rows[k].id),
  );
  expect(all.filter((k) => plan[k].is === "twice")).toEqual(twice);
  const rows = all.filter((k) => !twice.includes(k));
  const all0 = w.rows.map((r) => here.map((p) => may(r, p)));
  // the source's ID is certain: such a row is no other payment
  const level = all0.map((l) =>
    l.includes("id") ? l.map((x) => (x === "id" ? x : null)) : [...l],
  );
  const pick = (k: number, ...of: string[]) =>
    here.map((_, j) => j).filter((j) => of.includes(level[k][j] ?? ""));
  const mine = new Map<number, number>();
  for (const k of rows) {
    const p = plan[k];
    if (p.is === "same") mine.set(k, here.indexOf(p.here!));
  }
  // I1: a payment stands for one row
  expect(new Set(mine.values()).size).toBe(mine.size);
  // I2: as many sure pairs as there can be, the surest first
  const sure = [...mine].filter(([k, j]) => SURE.includes(level[k][j] ?? "")).map(([k]) => k);
  expect(sure.length).toBe(most(rows, (k) => pick(k, ...SURE)));
  expect(most(sure, (k) => pick(k, "id", "exact"))).toBe(most(rows, (k) => pick(k, "id", "exact")));
  const left = rows.filter((k) => !sure.includes(k));
  // a sure row holds one of several equal payments: each that the sure rows can do without stays open to the others
  const held = [...ways(sure, (k) => pick(k, ...SURE))].filter((way) => !way.includes(-1));
  const taken = here.map((_, j) => j).filter((j) => held.every((way) => way.includes(j)));
  const names = (k: number, j: number) => {
    const key = paymentRefKey(w.rows[k].ref);
    const p = here[j];
    const numbers = [
      p.recordedVia === "IMPORT" ? null : p.reference,
      p.recordedVia === "STAFF" ? null : p.notes,
    ];
    return !!key && numbers.map(paymentRefKey).includes(key);
  };
  for (const k of left)
    here.forEach((_, j) => {
      const claimed = rows.some((o) => all0[o][j] && names(o, j));
      if (taken.includes(j) || (claimed && !names(k, j))) level[k][j] = null;
    });
  // two numbers of two imports: a question only when all rows together would overpay. Every amount by itself.
  let sum = 0;
  for (const amount of new Set(left.map((k) => w.rows[k].amount))) {
    const these = left.filter((k) => w.rows[k].amount === amount);
    sum += amount * (these.length - most(these, (k) => pick(k, "loose")));
  }
  if (sum <= confirmedBalance(w.total, here as never))
    for (const k of left) level[k] = level[k].map((l) => (l === "over" ? null : l));
  const offered = new Map(left.map((k) => [k, pick(k, "loose", "ask", "over")]));
  // payments are equal when one sure row may be either of them
  const equals = (j: number) =>
    here
      .map((_, x) => x)
      .filter(
        (x) => x === j || sure.some((k) => [x, j].every((y) => pick(k, ...SURE).includes(y))),
      );
  // a number on one side only is no question, unless somebody else may be that payment or its equal
  const unsure = (k: number) => pick(k, "ask", "over").length > 0;
  for (let again = true; again;) {
    again = false;
    here.forEach((_, j) => {
      const who = left.filter((k) => equals(j).some((x) => level[k][x]));
      if (who.length > 1 && who.some(unsure))
        for (const k of who) if (level[k][j] === "loose") [level[k][j], again] = ["ask", true];
    });
  }
  const silent = left.filter((k) => mine.has(k));
  expect(silent.every((k) => level[k][mine.get(k)!] === "loose")).toBe(true);
  expect(silent.length).toBe(most(left, (k) => pick(k, "loose")));
  // I2, I3, I9: asked about every payment it may be, and about nothing the rules already know
  const asked = left.filter((k) => !mine.has(k) && unsure(k));
  for (const k of left) {
    const p = plan[k];
    if (mine.has(k)) continue;
    expect(p.is).toBe(asked.includes(k) ? "ask" : "new");
    if (p.is === "ask") expect(p.here.map((x) => here.indexOf(x))).toEqual(offered.get(k));
  }
  return new Map(asked.map((k) => [k, offered.get(k)!]));
}

/** What master recorded for the same file: one earlier payment of that amount and method, a day apart, per row. */
function master(w: World): number {
  const before = [...w.here];
  let sum = paid(w);
  for (const r of w.rows) {
    if (r.id && w.here.some((p) => p.reference === r.id)) continue;
    const j = r.id
      ? -1
      : before.findIndex(
          (p) =>
            p.amount === r.amount && p.method === r.method && nearBy(p.createdAt, r.createdAt) <= 1,
        );
    if (j >= 0) before.splice(j, 1);
    else sum += r.amount;
  }
  return sum;
}

/** Numbers that are the same in every run (mulberry32). */
const dice = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

/** One small file: an invoice, its payments and the rows. `ids`: every row has a source ID. */
function draw(rnd: () => number, ids = false): World {
  const some = <T>(...of: T[]): T => of[Math.floor(rnd() * of.length)];
  const date = () => day(some(15, 15, 15, 16, 20, 46));
  const number = () => some(null, null, "77", "88", "1042");
  const amount = () => some(50, 50, 50, 50, 20);
  const here = Array.from({ length: some(0, 1, 1, 2, 2, 3) }, () => {
    const at = date();
    const typed = some(at, at, date());
    const about = {
      amount: amount(),
      method: some("CHECK", "CHECK", "CHECK", "CREDIT_CARD", "CREDIT_NOTE"),
    };
    return some(
      () =>
        h(number(), {
          ...about,
          paidAt: at,
          createdAt: typed,
          checkDate: some(null, null, date()),
        }),
      () => i(number(), { ...about, createdAt: at, paidAt: typed }, some("", "", "Z1", "Z2")),
      () =>
        i(
          number(),
          { ...about, createdAt: at, paidAt: typed, recordedVia: null },
          some("", "", "Z1"),
        ),
    )();
  });
  const rows = Array.from({ length: some(1, 1, 2, 2, 3, 3, 4) }, () =>
    row(number() ?? "", {
      amount: amount(),
      method: some("CHECK", "CHECK", "CHECK", "OTHER"),
      createdAt: date(),
      id: ids ? some("Z1", "Z2", "Z3", "Z4") : some("", "", "", "Z1", "Z2"),
      other: rnd() < 0.2,
    }),
  );
  return { total: some(50, 100, 150, 200, 400), here, rows };
}

describe("planPayments: random files against the truth", () => {
  const FILES = Number(process.env.W3478_FILES ?? 3000);
  it.each([
    ["files", 3478, false],
    ["files where every row has an ID", 3480, true],
  ] as const)(`${FILES} %s, answered by the truth, every press sent twice`, (_name, seed, ids) => {
    const rnd = dice(seed);
    const some = <T>(...of: T[]): T => of[Math.floor(rnd() * of.length)];
    let truths = 0;
    const broken: string[] = [];
    for (let file = 0; file < FILES; file++) {
      const start = draw(rnd, ids);
      const { here, rows } = start;
      const fresh = (): Page => new Page({ ...start, here: here.map((p) => ({ ...p })) });
      let choices = new Map<number, number[]>();
      const look = fresh();
      try {
        choices = judge(look.w, look.w.here.slice(), look.send());
      } catch (e) {
        broken.push(`${(e as Error).message}\n${JSON.stringify({ file, start, last: look.last })}`);
      }
      const asked = [...choices.keys()];
      for (const way of ways(asked, (k) => choices.get(k)!)) {
        truths++;
        const truth = new Map(asked.map((k, n) => [k, way[n]]));
        const page = fresh();
        const now = page.w.here.slice();
        page.send();
        const say: Answers = {};
        rows.forEach((_, k) => {
          say[`payer:${k + 1}`] = some("invoice", "invoice", "skip");
        });
        // which payment here a row really is; a colleague's entry below can change it
        const real = new Map(asked.map((k) => [k, now[truth.get(k)!]]));
        /** What a person who sees the question says. */
        const sayPayment = (k: number) => {
          const p = page.last.plan[k];
          return p.is === "ask" && p.here.includes(real.get(k)!) ? "same" : "another";
        };
        // the truth of the books: what was here, and every real new row once (I6)
        let right = paid(start);
        page.last.plan.forEach((p, k) => {
          const isNew = p.is === "new" || (p.is === "ask" && truth.get(k)! < 0);
          const left = rows[k].other && say[`payer:${k + 1}`] === "skip";
          if (isNew && !left) right += rows[k].amount;
        });
        const event = rnd();
        const fixed = asked.filter(
          (k) => truth.get(k)! < 0 && !rows[k].other && (rows[k].ref || !rows[k].id),
        );
        const same = asked.filter((k) => truth.get(k)! >= 0);
        let atOnce = rnd() < 0.5;
        let voided = false;
        if (event < 0.15 && fixed.length) {
          // a colleague records one of the real new rows by hand
          const k = some(...fixed);
          const { ref, amount, method, createdAt } = rows[k];
          const typed = h(ref, { amount, method, createdAt, paidAt: createdAt });
          page.w.here.push(typed);
          real.set(k, typed);
        } else if (event < 0.3 && same.length) {
          const p = now[truth.get(some(...same))!];
          p.status = "VOID";
          right -= p.amount;
          atOnce = voided = true;
        }
        try {
          for (let press = 0; page.last.asked.length; press++) {
            if (press > 8) throw new Error("the questions never end");
            const open = page.last.asked;
            const now = atOnce
              ? open
              : open.filter((_, n) => n === press % open.length || rnd() < 0.3);
            const answers = now.map((q) => [
              q,
              q.startsWith("payer") ? say[q] : sayPayment(Number(q.split(":")[1]) - 1),
            ]);
            const [sent, again] = page.press(Object.fromEntries(answers));
            // I5: the same answers again write nothing
            expect([again.wrote, again.asked]).toEqual([0, sent.asked]);
            // I4: a question stays until it is answered, or its row is left out or found
            for (const k of open.filter((q) => !now.includes(q) && !sent.asked.includes(q))) {
              const n = Number(k.split(":")[1]);
              const done = sent.plan[n - 1].is === "same" || now.includes(`payer:${n}`);
              expect([k, done]).toEqual([k, true]);
            }
          }
          expect(paid(page.w)).toBe(right);
          // I10: with one row or one payment the sum is never further from the truth than master's
          const skipped = rows.some((r, k) => r.other && say[`payer:${k + 1}`] === "skip");
          if ((rows.length === 1 || here.length === 1) && !skipped && event >= 0.3)
            expect(Math.abs(paid(page.w) - right)).toBeLessThanOrEqual(
              Math.abs(master(start) - right),
            );
          // after a void, "import the file again" is how a payment of its own is written
          if (voided) continue;
          // I8: a longer file writes only its new row. I7: the file again writes nothing by itself
          const more = upload(page.w, undefined, [...rows, row("9001", { createdAt: day(200) })]);
          expect(more.wrote).toBe(1);
          expect(page.send().wrote).toBe(0);
        } catch (e) {
          const at = { file, start, truth: [...truth], say, here: page.w.here, last: page.last };
          broken.push(`${(e as Error).message}\n${JSON.stringify(at)}`);
        }
      }
    }
    expect(broken.slice(0, 3)).toEqual([]);
    expect(truths).toBeGreaterThan(FILES);
  });
});

describe("planPayments: the order of the payments and of the rows", () => {
  /** What the plan says, without places: each row with its kind, and for a question the payments it may be. */
  const told = (w: World, rows: Row[], here: Pay[]) =>
    planPayments(
      confirmedBalance(w.total, here as never),
      here,
      rows.map((r) => ({ ...r, settled: false })),
      null,
    )
      .map((x, k) =>
        JSON.stringify([rows[k], x.is, x.is === "ask" ? x.here.map((p) => p.id).sort() : 0]),
      )
      .sort()
      .join();
  const mixer = (rnd: () => number) => {
    const shuffle = <T>(of: T[]): T[] =>
      of
        .map((x) => [rnd(), x] as const)
        .sort(([a], [b]) => a - b)
        .map(([, x]) => x);
    /** Three times in another order, and what differs. */
    return (w: World) =>
      [1, 2, 3].flatMap(() => {
        const [first, mixed] = [told(w, w.rows, w.here), told(w, shuffle(w.rows), shuffle(w.here))];
        return first === mixed
          ? []
          : [{ total: w.total, here: w.here, rows: w.rows, first, mixed }];
      });
  };
  /** The first row with a source ID wins, so its place counts. */
  const twiceAnId = ({ rows }: World) => {
    const ids = rows.map((r) => r.id).filter(Boolean);
    return new Set(ids).size < ids.length;
  };

  const FILES = Number(process.env.W3478_FILES ?? 3000);
  it.each([
    ["files", 3478, false],
    ["files where every row has an ID", 3480, true],
  ] as const)(`${FILES} %s in three other orders: the same plan`, (_name, seed, ids) => {
    const [rnd, differs] = [dice(seed), mixer(dice(3479))];
    const broken: object[] = [];
    let files = 0;
    for (let file = 0; file < FILES; file++) {
      const w = draw(rnd, ids);
      if (twiceAnId(w)) continue;
      files++;
      const [found] = differs(w);
      if (found) broken.push({ file, ...found });
    }
    expect({ broken: broken.length, first: broken.slice(0, 3) }).toEqual({ broken: 0, first: [] });
    expect(files).toBeGreaterThan(FILES / 2);
  });

  // two files that the first version of the function planned by their order; the second has one source ID on two payments
  it.each<[string, World]>([
    [
      "7273",
      {
        total: 150,
        here: [
          i(null, {}, "Z2"),
          h(null, { createdAt: day(16), paidAt: day(16), checkDate: SEP15 }),
        ],
        rows: [row("88", { id: "Z1" }), row()],
      },
    ],
    [
      "21802",
      {
        total: 150,
        here: [
          i("88", { createdAt: day(16), paidAt: day(16), recordedVia: null }, "Z1"),
          i(null, {}, "Z1"),
          h(null),
        ],
        rows: [row("88", { id: "Z2" }), row(), row("", { createdAt: day(20) }), row("88")],
      },
    ],
  ])("file %s", (_file, w) => {
    const differs = mixer(dice(1));
    for (let n = 0; n < 20; n++) expect(differs(w)).toEqual([]);
  });
});
