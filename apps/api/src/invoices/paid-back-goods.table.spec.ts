/**
 * W-3415, the table test: every mix of the facts this change reads (what the invoice is, its status, the money on it, what
 * became of the kept credit), each door tried on each mix, set against what the same door did before the change. A door
 * that worked before and doesn't now is red, unless INTENDED says why. The real service runs over the in-memory world.
 *
 * BEFORE holds the answers of the same doors on the code before the change (master 9f724fe50e), one letter a door.
 */
jest.mock("../common/db-locks", () => ({
  ...jest.requireActual("../common/db-locks"),
  withAdvisoryLock: async (_o: unknown, fn: () => Promise<unknown>) => ({
    acquired: true,
    value: await fn(),
  }),
}));

import { withDiscountCutover } from "../common/testing/discount-cutover"; // first: it mocks the cutover date
import { roundMoney } from "@routeflow/pricing";
import { counterPay } from "./counter-payment-guard";
import type { InvoicesService } from "./invoices.service";
import { buildInvoicesService, realCreditNotes } from "./testing/kept-credit-db-fixture";
import { BY, DAY, world, type Row } from "./testing/kept-credit-memory-world";

/** What the invoice is. A copy of a pay-out invoice carries the same mark, so it is the `paidOut` draft. */
const KINDS: Record<string, Row> = {
  plain: {},
  opening: { legacyDocumentId: "doc-1" },
  fee: { feeForPaymentId: "pay-9" },
  paidOut: { feeForPaymentId: "paid-back:pay-a" },
  paidOutGoods: { feeForPaymentId: "paid-back:pay-a" }, // with the goods invoice of an earlier save still open
};
const STATES = ["DRAFT", "SENT", "PARTIAL", "PAID", "OVERDUE", "VOID", "WRITTEN_OFF"];
const check = (amount: number, more: Row = {}): Row => ({
  amount,
  method: "CHECK",
  checkStatus: "RECORDED",
  ...more,
});
const cash = (amount: number): Row => ({ amount, method: "CASH" });
const credited = (amount: number, id = "ap-2"): Row => ({
  amount,
  method: "ADVANCE",
  advancePaymentId: id,
});
const memo = (amount: number, id = "cn-1"): Row => ({
  amount,
  method: "CREDIT_NOTE",
  creditNoteId: id,
});
const MONEY: Record<string, Row[]> = {
  none: [],
  cash: [{ amount: 200, method: "CASH" }],
  someCash: [{ amount: 120, method: "CASH" }],
  check: [check(200)],
  bounced: [check(200, { status: "VOID", checkStatus: "BOUNCED" })],
  waiting: [check(200, { status: "DRAFT" })],
  cashWaiting: [{ amount: 120, method: "CASH" }, check(80, { status: "DRAFT" })],
  credit: [credited(200)],
  memo: [memo(200)],
  creditMemo: [credited(100), memo(100)],
  creditCash: [credited(100), cash(100)],
  memoCash: [memo(100), cash(100)],
  creditWaiting: [credited(120), check(80, { status: "DRAFT" })],
  cashOwnMemo: [cash(200)], // and a credit memo of 20.00 for its first line, not used yet
};
const GOODS = { description: "acme case", productId: null, qty: 1, unitPrice: 50, taxRate: 0 };

let w = world({ check: 500 });
let svc: InvoicesService;
beforeAll(async () => {
  const now: any = new Proxy({}, { get: (_t, key) => w.db[key] });
  svc = await buildInvoicesService(now, {} as any);
  Object.assign(svc as any, {
    numbering: { reserveNext: () => w.reserveNext() },
    ledger: { settleRegulatedLedger: async () => ({ written: 0, amendedPeriod: null }) },
    creditNotes: realCreditNotes(now),
  });
});
withDiscountCutover();
beforeEach(() => {
  jest.spyOn(counterPay, "voidScope").mockResolvedValue(null as any);
});
afterEach(() => jest.restoreAllMocks());

/** A credit memo of 20.00 made from the invoice, for its first line; `uncited`: for no line. */
function ownMemo(uncited = false) {
  w.t.creditNote.push({
    ...{ id: "cn-9", tenantId: "t-1", customerId: "c-1", creditNoteNumber: "cn-9", amount: 20 },
    ...{ amountUsed: 0, status: "ISSUED", appliedToInvoiceId: null, invoiceId: "x" },
  });
  if (!uncited)
    w.t.creditNoteItem.push({ creditNoteId: "cn-9", invoiceItemId: "l-0", qty: 0.1, amount: 20 });
}

function seed(kind: string, status: string, money: string) {
  w = world({ check: 500, invoiceA: 300, refunds: [{ amount: 200 }] });
  const doc = { ...w.t.invoice[0], updatedAt: DAY, paidAt: status === "PAID" ? DAY : null };
  const put = (id: string, total: number, more: Row) =>
    w.t.invoice.push({ ...doc, id, invoiceNumber: id, total, subtotal: total, ...more });
  put("x", 200, { status, ...KINDS[kind] });
  if (kind === "paidOutGoods") put("goods", 50, { status: "SENT" });
  const systemKind = ["plain", "opening"].includes(kind) ? null : "NSF_FEE";
  for (const [i, subtotal] of [120, 80].entries())
    w.t.invoiceItem.push({
      id: `l-${i}`,
      invoiceId: "x",
      systemKind,
      description: `acme line ${i}`,
      productId: null,
      qty: 1,
      unitPrice: subtotal,
      subtotal,
      taxRate: 0,
      discount: 0,
      position: i,
    });
  if (money === "cashOwnMemo") ownMemo();
  for (const [i, p] of MONEY[money].entries()) {
    const spent = { tenantId: "t-1", customerId: "c-1", amount: p.amount, reference: null };
    if (p.advancePaymentId)
      w.t.advancePayment.push({ ...spent, id: p.advancePaymentId, balance: 0, method: "CASH" });
    if (p.creditNoteId)
      w.t.creditNote.push({
        ...{ ...spent, id: p.creditNoteId, creditNoteNumber: p.creditNoteId, amountUsed: p.amount },
        ...{ status: "APPLIED", appliedToInvoiceId: "x", invoiceId: null, expiresAt: null },
      });
    w.t.invoicePayment.push({
      id: `x-${i}`,
      tenantId: "t-1",
      invoiceId: "x",
      status: "PAID",
      checkStatus: null,
      paymentGroupId: null,
      paidAt: DAY,
      createdAt: DAY,
      reference: "2042",
      ...p,
    });
  }
}

const items = () =>
  w.t.invoiceItem
    .filter((l) => l.invoiceId === "x")
    .map(({ id, productId, description, qty, unitPrice, taxRate, discount }) => ({
      ...{ id, productId, description, qty, unitPrice, taxRate, discount },
    }));
const body = (more: Row): any => ({
  expectedUpdatedAt: w.t.invoice.find((i) => i.id === "x")!.updatedAt.toISOString(),
  ...more,
});
const save = (more: Row) => svc.update("x", body(more), BY);
const shown = async (more: Row) => {
  const said: any = await svc.previewEdit("x", body(more), BY);
  if (said.wouldRefuse) throw Object.assign(new Error(), { response: { code: said.wouldRefuse } });
};
const onX = (key: string, value: string) =>
  w.t.invoicePayment.filter((p) => p.invoiceId === "x").find((p) => p[key] === value);
const priced = (unitPrice: number) => [items()[0], { ...items()[1], unitPrice }];
const swapped = () => [items()[0], { ...GOODS, unitPrice: 80 }];

const bothSwapped = () => [120, 80].map((unitPrice) => ({ ...GOODS, unitPrice }));

/** Each door, and its letter's place in a cell. `null`: the mix has nothing for this door. */
const DOORS: Record<string, () => Promise<unknown> | null> = {
  "a note alone": () => save({ notes: "acme" }),
  "a shipping fee alone": () => save({ shippingFee: 10 }),
  "the page saved as it is": () => save({ items: items() }),
  "goods added": () => save({ items: [...items(), GOODS] }),
  "a line swapped for goods": () => save({ items: swapped() }),
  "a line removed": () => save({ items: items().slice(0, 1) }),
  "every line replaced": () => save({ items: [GOODS] }),
  "What changes, goods added": () => shown({ items: [...items(), GOODS] }),
  "What changes, a line swapped": () => shown({ items: swapped() }),
  "the check returned with a fee": () => {
    const p = onX("method", "CHECK");
    return p
      ? svc.setCheckStatus("x", p.id, { status: "BOUNCED", nsfFeeAmount: 25 } as any, BY)
      : null;
  },
  "the waiting payment cleared": () => {
    const p = onX("status", "DRAFT");
    const dto: any = { amount: p?.amount, method: "CHECK", status: "PAID" };
    return p ? svc.updatePayment("x", p.id, dto, { user: BY } as any) : null;
  },
  "a payment removed": () =>
    onX("status", "PAID") ? svc.deletePayment("x", onX("status", "PAID")!.id, BY) : null,
  "a copy": () => svc.duplicate("x", BY),
  "a line lowered": () => save({ items: priced(30) }),
  "a line raised": () => save({ items: priced(100) }),
};

/** Each answer's letter: `s` it saves or shows, `-` nothing for this door. */
const LETTER: Record<string, string> = {
  ok: "s",
  "-": "-",
  "400": "4",
  "409": "9",
  "404": "N",
  INVOICE_TOTAL_BELOW_PAID: "B",
  PENDING_PAYMENT: "P",
  VOID: "V",
  WRITTEN_OFF: "W",
  INVOICE_WRITTEN_OFF_LOCKED: "L",
  KEPT_CREDIT_UNRECONCILED: "U",
  CREDIT: "C",
};
/** Money down, one group for each of STATES across, one letter for each of DOORS. Every kind had the same answers. */
const BEFORE: Record<string, string> = {
  none: "sssssssss---sss sssssssss---sss sssssssss---sss sssssssss---sss sssssssss---sss VVVVVVVVV---sVV WWWWWWWWW---sWW",
  cash: "sssssBBss--ssBs sssssssss--ssss sssssssss--ssss sssssssss--ssss sssssssss--ssss VVVVVVVVV--4sVV WWWWWWWWW--LsWW",
  someCash:
    "ssssssBss--ssss sssssssss--ssss sssssssss--ssss sssssssss--ssss sssssssss--ssss VVVVVVVVV--4sVV WWWWWWWWW--LsWW",
  check:
    "sssssBBsss-ssBs ssssssssss-ssss ssssssssss-ssss ssssssssss-ssss ssssssssss-ssss VVVVVVVVVs-4sVV WWWWWWWWWL-LsWW",
  bounced:
    "sssssssss4--sss sssssssss4--sss sssssssss4--sss sssssssss4--sss sssssssss4--sss VVVVVVVVV4--sVV WWWWWWWWW4--sWW",
  waiting:
    "sssssssssss-sss sPsPsPPPsss-sPP sPsPsPPPsss-sPP sPsPsPPPsss-sPP sPsPsPPPsss-sPP VVVVVVVVVs4-sVV WWWWWWWWWLL-sWW",
  cashWaiting:
    "ssssssBssssssss sPsPsPBPsssssPP sPsPsPBPsssssPP sPsPsPBPsssssPP sPsPsPBPsssssPP VVVVVVVVVs44sVV WWWWWWWWWLLLsWW",
  credit:
    "sssssBBss--ssBs sssssBBss--ssBs sssssBBss--ssBs sssssBBss--ssBs sssssBBss--ssBs VVVVVVVVV--4sVV WWWWWWWWW--LsWW",
  memo: "sssssBBss--4sBs sssssBBss--4sBs sssssBBss--4sBs sssssBBss--4sBs sssssBBss--4sBs VVVVVVVVV--4sVV WWWWWWWWW--LsWW",
  creditMemo:
    "sssssBBss--ssBs sssssBBss--ssBs sssssBBss--ssBs sssssBBss--ssBs sssssBBss--ssBs VVVVVVVVV--4sVV WWWWWWWWW--LsWW",
  creditCash:
    "sssssBBss--ssBs sssssBBss--ssBs sssssBBss--ssBs sssssBBss--ssBs sssssBBss--ssBs VVVVVVVVV--4sVV WWWWWWWWW--LsWW",
  memoCash:
    "sssssBBss--4sBs sssssBBss--4sBs sssssBBss--4sBs sssssBBss--4sBs sssssBBss--4sBs VVVVVVVVV--4sVV WWWWWWWWW--LsWW",
  creditWaiting:
    "ssssssBssssssss sPsPsPBPsssssPP sPsPsPBPsssssPP sPsPsPBPsssssPP sPsPsPBPsssssPP VVVVVVVVVs44sVV WWWWWWWWWLLLsWW",
  cashOwnMemo:
    "sssssBBss--ssBs sssssBBss--ssBs sssssBBss--ssBs sssssBBss--ssBs sssssBBss--ssBs VVVVVVVVV--4sVV WWWWWWWWW--LsWW",
};
/** Credit down; invoice PAID, then WRITTEN_OFF; one letter for each of UNDO. Every customer had the same answers. */
const UNDO_BEFORE: Record<string, string> = {
  unused: "ssss94 LLLL94",
  applied: "ssss94 LLLL94",
  paidOut: "ssUU94 LLUU94",
  partPaidOut: "ssUU94 LLUU94",
  appliedAndPaidOut: "ssUU94 LLUU94",
  waitingPayOut: "ssss94 LLLL94",
  wholeCheckPaidOut: "NNNNNs NNNNNs",
};

const codeOf = (e: any): string => {
  const said = e?.response ?? {};
  return said.reason ?? said.code ?? (said.message ? `${e.status}` : `BROKEN ${e?.message}`);
};
const tried = (door: () => Promise<unknown> | null): Promise<string> =>
  Promise.resolve()
    .then(() => door())
    .then((r) => (r === null ? "-" : "ok"), codeOf)
    .then((said) => LETTER[said] ?? said);
const owes = () =>
  w.t.invoice
    .filter((i) => !["DRAFT", "VOID", "WRITTEN_OFF"].includes(i.status))
    .reduce(
      (s, i) =>
        w.t.invoicePayment
          .filter((p) => p.invoiceId === i.id && p.status === "PAID")
          .reduce((x, p) => roundMoney(x - p.amount), roundMoney(s + i.total)),
      0,
    );

/** The check that kept the credit: what the credit was used for, and each way the check is undone. */
const CREDIT: Record<string, Parameters<typeof world>[0]> = {
  unused: { check: 500, invoiceA: 300 },
  applied: { check: 500, invoiceA: 300, usedOnB: 200 },
  paidOut: { check: 500, invoiceA: 300, refunds: [{ amount: 200 }] },
  partPaidOut: { check: 500, invoiceA: 300, refunds: [{ amount: 120 }] },
  appliedAndPaidOut: { check: 500, invoiceA: 300, usedOnB: 80, refunds: [{ amount: 120 }] },
  waitingPayOut: { check: 500, invoiceA: 300, refunds: [{ amount: 200, status: "PENDING" }] },
  wholeCheckPaidOut: { check: 500, refunds: [{ amount: 200 }] },
};
const CUSTOMER: Record<string, Row> = {
  live: {},
  removed: { deletedAt: DAY },
  walkIn: { isWalkIn: true },
};
const returned =
  (more: Row = {}) =>
  () =>
    svc.setCheckStatus("inv-a", "pay-a", { status: "BOUNCED", ...more } as any, BY);
const UNDO: Record<string, () => Promise<unknown>> = {
  returned: returned(),
  "returned with a fee": returned({ nsfFeeAmount: 25 }),
  removed: () => svc.deletePayment("inv-a", "pay-a", BY, { reason: "STAFF_VOID" } as any),
  voided: () => svc.voidPayment("inv-a", "pay-a", BY, { reason: "STAFF_VOID" } as any),
  misapplied: () => svc.voidPayment("inv-a", "pay-a", BY, { reason: "MISAPPLIED" } as any),
  "the kept check returned": () => w.bounceKept(),
};

const credit = () =>
  w.t.creditNote.reduce(
    (s, c) => roundMoney(s + c.amount - c.amountUsed),
    w.t.advancePayment.reduce((s, a) => roundMoney(s + a.balance), 0),
  );
const live = (i: Row) => ["SENT", "PARTIAL", "PAID", "OVERDUE"].includes(i.status);
/** Issued invoices of the pay-out kind holding more confirmed money than their total. */
const overPaid = () =>
  w.t.invoice.filter(
    (i) =>
      live(i) &&
      w.t.invoicePayment
        .filter((p) => p.invoiceId === i.id && p.status === "PAID")
        .reduce((s, p) => roundMoney(s + p.amount), 0) > i.total,
  );

type Cell = {
  kind: string;
  at: string;
  door: string;
  before: string;
  now: string;
  net: number;
  over: number;
};
const cells: Cell[] = [];
const isPaidOut = (c: Cell) => c.kind.startsWith("paidOut");

describe("each door on each mix of kind, status and money", () => {
  beforeAll(async () => {
    jest.spyOn(counterPay, "voidScope").mockResolvedValue(null as any);
    for (const kind of Object.keys(KINDS))
      for (const [s, status] of STATES.entries())
        for (const money of Object.keys(MONEY))
          for (const [d, [door, run]] of Object.entries(DOORS).entries()) {
            seed(kind, status, money);
            const now = await tried(run);
            const before = BEFORE[money].split(" ")[s][d];
            const net = roundMoney(owes() - credit() - (kind === "paidOutGoods" ? 50 : 0));
            cells.push({
              kind,
              at: status + " " + money,
              door,
              before,
              now,
              net,
              over: overPaid().length,
            });
          }
  }, 240_000);

  it("what saved or showed before still does", () => {
    expect(cells).toHaveLength(5 * 7 * 14 * 15);
    expect(cells.filter((c) => c.before === "s" && c.now !== "s")).toEqual([]);
  });

  it("the only other answers are the pay-out's own: a payment to clear stops no save, credit follows as cash does", () => {
    const all = cells.filter((c) => c.before !== c.now);
    // W-3638: on any other invoice a payment to clear stops only a total below the live payments
    const ordinary = all.filter((c) => !isPaidOut(c));
    expect(ordinary.filter((c) => !/aiting$/.test(c.at))).toEqual([]);
    expect(
      [...new Set(ordinary.map((c) => c.door + ": " + c.before + " to " + c.now))].sort(),
    ).toEqual([
      "What changes, goods added: P to s",
      "a line raised: P to s",
      "a shipping fee alone: P to s",
      "goods added: P to s",
    ]);
    const changed = all.filter(isPaidOut);
    const said = (waiting: boolean) => {
      const of = changed.filter((c) => /aiting$/.test(c.at) === waiting);
      return [...new Set(of.map((c) => c.door + ": " + c.before + " to " + c.now))].sort();
    };
    expect(said(true)).toEqual([
      "What changes, goods added: P to s",
      "a line lowered: P to s",
      "a line raised: P to s",
      "a line removed: P to s",
      "a shipping fee alone: P to s",
      "every line replaced: B to P", // refused both ways; now for the reason that holds
      "goods added: P to s",
    ]);
    expect(said(false)).toEqual([
      "a line lowered: B to s",
      "a line removed: B to s",
      "every line replaced: B to C", // a credit memo made from the invoice stands on one of its lines
      "every line replaced: B to s",
    ]);
    const before = changed.filter((c) => !/aiting$/.test(c.at)).map((c) => c.at.split(" ")[1]);
    expect([...new Set(before)].sort()).toEqual([
      "cashOwnMemo",
      "credit",
      "creditCash",
      "creditMemo",
      "memo",
      "memoCash",
    ]);
  });

  it("the customer owes the same as with an ordinary invoice, credit counted", () => {
    const plain = new Map(cells.filter((c) => c.kind === "plain").map((c) => [c.at + c.door, c]));
    const other = cells.filter((c) => {
      const p = plain.get(c.at + c.door)!;
      return c.now === "s" && p.now === "s" && c.net !== p.net;
    });
    // INTENDED: the fee is its own issued invoice, so it is owed even when the invoice itself isn't
    expect([...new Set(other.map((c) => c.door + ", " + c.at.split(" ")[0]))].sort()).toEqual([
      "the check returned with a fee, DRAFT",
      "the check returned with a fee, VOID",
    ]);
  });

  it("no save leaves a pay-out invoice holding more than its total", () => {
    const saved = cells.filter((c) => isPaidOut(c) && c.now === "s" && c.over > 0);
    expect([...new Set(saved.map((c) => c.door + ", " + c.at.split(" ")[1]))]).toEqual([]);
  });
});

describe("each way the check that kept the credit is undone", () => {
  it("what worked before still does, and the credit paid out no longer stops it", async () => {
    const lost: string[] = [];
    const changed = new Set<string>();
    for (const kept of Object.keys(CREDIT))
      for (const who of Object.keys(CUSTOMER))
        for (const [s, status] of ["PAID", "WRITTEN_OFF"].entries())
          for (const [d, [door, run]] of Object.entries(UNDO).entries()) {
            w = world({ ...CREDIT[kept], customer: CUSTOMER[who] });
            for (const i of w.t.invoice) i.updatedAt = DAY;
            const a = w.t.invoice.find((i) => i.id === "inv-a");
            if (a) a.status = status;
            const before = UNDO_BEFORE[kept].split(" ")[s][d];
            const now = await tried(run);
            if (before === "s" && now !== "s") lost.push([kept, who, status, door].join(" "));
            if (before !== now) changed.add([status, door + ":", before, "to", now].join(" "));
          }
    expect(lost).toEqual([]);
    expect([...changed].sort()).toEqual([
      "PAID removed: U to s",
      "PAID voided: U to s",
      "WRITTEN_OFF removed: U to L", // written off: it asks first, as every void there does
      "WRITTEN_OFF voided: U to L",
    ]);
  }, 60_000);
});

/** What the smaller pay-out invoice no longer needs is free again, where it came from; what it needs stays on it. */
describe("a pay-out line swapped for goods, by what is on the invoice", () => {
  const start = (rows: Row[], split = false) => {
    MONEY.mixed = rows;
    seed("paidOut", "PAID", "mixed");
    delete MONEY.mixed;
    if (!split) return;
    // 80.00 + 40.00 + 80.00
    const first = w.t.invoiceItem.find((l) => l.id === "l-0")!;
    w.t.invoiceItem.push({ ...first, id: "l-2", unitPrice: 40, subtotal: 40, position: 2 });
    Object.assign(first, { unitPrice: 80, subtotal: 80 });
  };
  const paidOn = (id: string) =>
    w.t.invoicePayment
      .filter((p) => p.invoiceId === id && p.status === "PAID")
      .reduce((s, p) => roundMoney(s + p.amount), 0);
  const x = () => w.t.invoice.find((i) => i.id === "x")!;
  /** [status, total, paid] of the pay-out invoice; [total, paid] of each goods invoice; the credit free. */
  const says = () => {
    const goods = w.t.invoice.filter((i) => i.id !== "x" && i.id !== "inv-a");
    const of = [x().status, x().total, paidOn("x")];
    return [of, goods.map((i) => [i.total, paidOn(i.id)]), credit()];
  };
  const DONE = [["PAID", 120, 120], [[80, 0]], 80];
  /** What the pages say: what the answer says became, or went back to, credit. */
  const moved = (r: any) => [r.creditReturned ?? 0, r.creditCreated ?? 0];
  const swap = (id: string, unitPrice: number) =>
    save({ items: [...items().filter((l) => l.id !== id), { ...GOODS, unitPrice }] });

  const MIXES: Array<[string, Row[], number[]]> = [
    // what is on it, [given back, made into new credit] by a cut of 80.00
    ["cash", [cash(200)], [0, 80]],
    ["credit", [credited(200)], [80, 0]],
    ["a credit memo", [memo(200)], [80, 0]],
    ["two credits", [credited(150), credited(50, "ap-3")], [80, 0]],
    ["two credit memos", [memo(150), memo(50, "cn-2")], [80, 0]],
    ["credit and a credit memo", [credited(150), memo(50)], [80, 0]],
    ["credit and cash", [credited(100), cash(100)], [80, 0]],
    ["credit 150.00 and cash 50.00", [credited(150), cash(50)], [80, 0]],
    ["credit 50.00 and cash 150.00", [credited(50), cash(150)], [50, 30]],
    ["a credit memo and cash", [memo(50), cash(150)], [50, 30]],
    ["credit, a credit memo and cash", [credited(30), memo(30), cash(140)], [60, 20]],
  ];

  it.each(MIXES)("%s: 80.00 owed, 80.00 free, as What changes said", async (_n, rows, back) => {
    start(rows);
    const said: any = await svc.previewEdit("x", body({ items: swapped() }), BY);
    expect([said.wouldRefuse, said.statusAfter, said.balanceAfter]).toEqual([null, "PAID", 0]);
    expect([said.totalAfter, said.goodsInvoice]).toEqual([120, { total: 80, owed: 80 }]);
    const res: any = await save({ items: swapped() });
    expect(says()).toEqual(DONE);
    expect(moved(said)).toEqual(back);
    expect(res.invoicesRestated.map(moved)).toEqual([back]);
    expect([res.status, res.paidAt, x().paidAt]).toEqual(["PAID", DAY, DAY]); // paid since the same day
  });

  it.each(MIXES)("%s: saved again unchanged, nothing moves", async (_n, rows) => {
    start(rows);
    await save({ items: swapped() });
    const stored = JSON.stringify(w.t);
    await save({ items: items() });
    expect(JSON.stringify(w.t)).toBe(stored);
  });

  it.each(MIXES)("%s: made smaller twice", async (_n, rows) => {
    start(rows, true);
    await swap("l-1", 80);
    await swap("l-2", 40);
    const goods = [
      [80, 0],
      [40, 0],
    ];
    expect(says()).toEqual([["PAID", 80, 80], goods, 120]);
  });

  it.each(MIXES)("%s: the same save sent twice", async (_n, rows) => {
    start(rows);
    const sent = body({ items: swapped() });
    await svc.update("x", sent, BY);
    await svc.update("x", sent, BY);
    expect(says()).toEqual(DONE);
  });

  it.each(MIXES)("%s: a pay-out line taken off, nothing added", async (_n, rows, back) => {
    start(rows);
    const said: any = await svc.previewEdit("x", body({ items: items().slice(0, 1) }), BY);
    const res: any = await save({ items: items().slice(0, 1) });
    expect(says()).toEqual([["PAID", 120, 120], [], 80]);
    expect([moved(said), res.invoicesRestated.map(moved)]).toEqual([back, [back]]);
  });

  it("each part goes back to the credit or memo it came from", async () => {
    start([credited(100), memo(60), cash(40)]);
    await save({ items: swapped() });
    expect(w.t.creditNote).toMatchObject([{ amountUsed: 0, status: "ISSUED", appliedAt: null }]);
    expect(w.t.advancePayment).toMatchObject([{ id: "ap-1" }, { id: "ap-2", balance: 20 }]);
    const why = w.t.auditLog.filter((l) => l.action === "credit-note.unapplied");
    expect(why.map((l) => l.meta.extra)).toEqual([{ cause: "invoice-edit" }]);
  });

  it("the credit used last goes back first", async () => {
    const later = new Date(DAY.getTime() + 60_000);
    start([{ ...credited(100), createdAt: later }, credited(100, "ap-3")]);
    await save({ items: swapped() });
    expect(w.t.advancePayment.map((a) => [a.id, a.balance])).toEqual([
      ["ap-1", 0],
      ["ap-2", 80],
      ["ap-3", 0],
    ]);
  });

  it("credit already taken off the invoice doesn't go back a second time", async () => {
    const later = new Date(DAY.getTime() + 60_000);
    start([credited(200), { ...credited(200, "ap-3"), status: "VOID", createdAt: later }]);
    await save({ items: swapped() });
    expect(paidOn("x")).toBe(120);
    expect(w.t.advancePayment.find((a) => a.id === "ap-2")!.balance).toBe(80);
  });

  it("credit with no record of where it came from can't go back, and stops no save", async () => {
    start([{ amount: 200, method: "ADVANCE" }]);
    await save({ items: swapped() });
    expect([x().total, paidOn("x"), credit()]).toEqual([120, 200, 0]);
  });

  it.each([
    ["credit", [credited(120)]],
    ["a credit memo", [memo(120)]],
    ["cash", [cash(120)]],
  ])("%s 120.00 and a check of 80.00 that clears after the swap", async (_n, rows) => {
    start([...rows, check(80, { status: "DRAFT" })]);
    x().status = "PARTIAL";
    await save({ items: swapped() });
    expect(says()).toEqual([["PAID", 120, 120], [[80, 0]], 0]);
    const dto: any = { amount: 80, method: "CHECK", status: "PAID" };
    const done: any = await svc.updatePayment("x", "x-1", dto, { user: BY } as any);
    expect(done.status).toBe("PAID");
    expect(says()).toEqual(DONE);
  });

  /** Cash 200.00, and a credit memo of 20.00 made from the invoice: for a line of it, or for none. */
  const beside = (line: string | null) => {
    start([cash(200)]);
    ownMemo(!line);
    for (const i of w.t.creditNoteItem) i.invoiceItemId = line;
  };

  it.each(["l-0", "l-1", null])("beside a credit memo made from it, for line %s", async (line) => {
    beside(line);
    const said: any = await svc.previewEdit("x", body({ items: swapped() }), BY);
    expect([said.wouldRefuse, moved(said)]).toEqual([null, [0, 80]]);
    await save({ items: swapped() });
    expect(says()).toEqual([["PAID", 120, 120], [[80, 0]], 100]);
  });

  it("beside one, a line taken off: refused when the memo may be for it, as on any invoice", async () => {
    beside("l-0");
    await save({ items: items().slice(0, 1) });
    expect(says()).toEqual([["PAID", 120, 120], [], 100]);
    for (const line of ["l-1", null]) {
      beside(line);
      const off = save({ items: items().slice(0, 1) });
      await expect(off).rejects.toMatchObject({ response: { reason: "CREDIT" } });
      expect(says()).toEqual([["PAID", 200, 200], [], 20]);
    }
  });

  it("the switch for paid invoices off: a check of 200.00 still clears after the swap", async () => {
    start([check(200, { status: "DRAFT" })]);
    x().status = "SENT";
    w.t.systemConfig = [{ tenantId: "t-1", key: "invoices.correctIssued", value: "false" }];
    await save({ items: swapped() });
    const dto: any = { amount: 200, method: "CHECK", status: "PAID" };
    await svc.updatePayment("x", "x-0", dto, { user: BY } as any);
    expect(says()).toEqual(DONE);
  });

  describe("the switch for paid invoices off, as before", () => {
    const off = (status: string, rows: Row[]) => {
      start(rows);
      x().status = status;
      w.t.systemConfig = [{ tenantId: "t-1", key: "invoices.correctIssued", value: "false" }];
    };

    it.each<[string, string, Row[], any]>([
      ["part paid", "OVERDUE", [cash(120)], [["PAID", 120, 120], [[80, 0]], 0]],
      ["part paid", "SENT", [cash(120)], [["PAID", 120, 120], [[80, 0]], 0]],
      ["paid", "OVERDUE", [cash(200)], DONE],
      ["paid by credit", "SENT", [credited(200)], DONE],
      [
        "part paid, a check waiting",
        "SENT",
        [cash(120), check(80, { status: "DRAFT" })],
        [["PAID", 120, 120], [[80, 0]], 0],
      ],
    ])("%s, marked %s: goods of the same amount save", async (_n, status, rows, after) => {
      off(status, rows);
      const said: any = await svc.previewEdit("x", body({ items: swapped() }), BY);
      expect([said.wouldRefuse, said.balanceAfter]).toEqual([null, 0]);
      expect(said.goodsInvoice).toEqual({ total: 80, owed: 80 });
      await save({ items: swapped() });
      expect(says()).toEqual(after);
    });

    it.each<[string, Row[]]>([
      ["paid", [cash(200)]],
      ["part paid, a check waiting", [cash(120), check(80, { status: "DRAFT" })]],
    ])("%s: both lines swapped for goods of the same amounts save", async (_n, rows) => {
      for (const value of ["false", "true"]) {
        off("SENT", rows);
        w.t.systemConfig[0].value = value;
        const said: any = await svc.previewEdit("x", body({ items: bothSwapped() }), BY);
        expect(said.wouldRefuse).toBeNull();
        await save({ items: bothSwapped() });
        expect([x().total, x().feeForPaymentId, paidOn("x"), credit()]).toEqual([
          200,
          null,
          rows[0].amount,
          0,
        ]);
      }
    });

    it("what lowers or raises the bill is refused, and so is any change of one marked paid", async () => {
      const cheaper = () => [items()[0], { ...GOODS, unitPrice: 60 }];
      const dearer = () => [items()[0], { ...GOODS, unitPrice: 90 }];
      for (const [status, rows, change] of [
        ["OVERDUE", [cash(120)], cheaper],
        ["OVERDUE", [cash(120)], dearer],
        ["PARTIAL", [cash(120)], swapped],
        ["PAID", [cash(200)], swapped],
      ] as Array<[string, Row[], () => Row[]]>) {
        off(status, rows);
        const stored = says();
        const reason = { response: { code: "INVOICE_EDIT_REFUSED", reason: "PAID" } };
        await expect(save({ items: change() })).rejects.toMatchObject(reason);
        expect(says()).toEqual(stored);
      }
    });
  });

  it("the switch off: an ordinary paid invoice made smaller is refused, as before", async () => {
    start([cash(200)]);
    Object.assign(x(), { feeForPaymentId: null, status: "SENT" });
    w.t.systemConfig = [{ tenantId: "t-1", key: "invoices.correctIssued", value: "false" }];
    await expect(save({ items: priced(60) })).rejects.toMatchObject({
      response: { code: "INVOICE_TOTAL_BELOW_PAID" },
    });
  });

  /** A credit memo whose own invoice was deleted since: it may never be free credit again, so it can only pay the goods. */
  describe("paid by a credit memo whose invoice was deleted", () => {
    const gone = (rows: Row[], ids = ["cn-1"], split = false) => {
      start(rows, split);
      const mark = { entityType: "CreditNote", action: "SOURCE_DELETED" };
      w.t.auditLog.push(...ids.map((entityId) => ({ ...mark, entityId })));
    };
    const used = () => w.t.creditNote.map((c) => [c.id, c.amountUsed, c.status]);

    it.each<[string, Row[], string[], number, number[]]>([
      // what is on it, the memos that are gone, what of it pays the goods, [given back, made into new credit]
      ["the memo alone", [memo(200)], ["cn-1"], 80, [0, 0]],
      ["two of them", [memo(150), memo(50, "cn-2")], ["cn-1", "cn-2"], 80, [0, 0]],
      ["cash for a part", [memo(150), cash(50)], ["cn-1"], 30, [0, 50]],
      ["cash for all of it", [memo(100), cash(100)], ["cn-1"], 0, [0, 80]],
      ["credit for a part", [memo(150), credited(50)], ["cn-1"], 30, [50, 0]],
      ["another memo for a part", [memo(150), memo(50, "cn-2")], ["cn-1"], 30, [50, 0]],
      ["credit and cash", [memo(150), credited(30), cash(20)], ["cn-1"], 30, [30, 20]],
    ])("%s, a line swapped for goods: as What changes said", async (_n, rows, ids, pays, back) => {
      gone(rows, ids);
      const said: any = await svc.previewEdit("x", body({ items: swapped() }), BY);
      expect([said.wouldRefuse, said.statusAfter]).toEqual([null, "PAID"]);
      expect([said.balanceAfter, moved(said)]).toEqual([0, back]);
      expect(said.goodsInvoice).toEqual({ total: 80, owed: 80 - pays });
      const res: any = await save({ items: swapped() });
      expect(says()).toEqual([["PAID", 120, 120], [[80, pays]], 80 - pays]);
      expect([res.invoicesRestated.map(moved), res.paidAt]).toEqual([[back], DAY]);
      const stored = JSON.stringify(w.t);
      await save({ items: items() });
      expect(JSON.stringify(w.t)).toBe(stored); // saved again unchanged
    });

    it("the goods are paid, by the same memo and the person who saved", async () => {
      gone([memo(200)]);
      await save({ items: swapped() });
      expect(used()).toEqual([["cn-1", 200, "APPLIED"]]);
      const made = w.t.invoice.at(-1)!;
      expect(made.status).toBe("PAID");
      expect(w.t.invoicePayment.at(-1)).toMatchObject({
        ...{ invoiceId: made.id, creditNoteId: "cn-1", method: "CREDIT_NOTE", amount: 80 },
        ...{ recordedVia: "STAFF", recordedById: BY.sub },
      });
    });

    it("an expired memo with money left stays expired: only the goods get some of it", async () => {
      gone([memo(150), cash(50)]);
      const expiresAt = new Date("2020-01-01T00:00:00Z");
      Object.assign(w.t.creditNote[0], { amount: 250, status: "ISSUED", expiresAt });
      await save({ items: swapped() });
      expect(says()[1]).toEqual([[80, 30]]);
      expect(w.t.creditNote).toMatchObject([{ amountUsed: 150, status: "ISSUED", expiresAt }]);
      const stored = JSON.stringify(w.t);
      await save({ items: items() });
      expect(JSON.stringify(w.t)).toBe(stored); // saved again unchanged
    });

    it("with cash beside it and cheaper goods: only what the cash leaves, nothing more of the memo", async () => {
      gone([memo(150), cash(50)]);
      w.t.creditNote[0].amount = 250; // 100.00 of it was never used
      await save({ items: [items()[0], GOODS] });
      expect(says()).toEqual([["PAID", 120, 120], [[50, 30]], 150]);
      expect(w.t.creditNote[0].amountUsed).toBe(150);
    });

    it("made smaller twice, and the same save sent twice", async () => {
      gone([memo(200)], ["cn-1"], true);
      const sent = body({
        items: [...items().filter((l) => l.id !== "l-1"), { ...GOODS, unitPrice: 80 }],
      });
      await svc.update("x", sent, BY);
      await svc.update("x", sent, BY);
      await swap("l-2", 40);
      const goods = [
        [80, 80],
        [40, 40],
      ];
      expect(says()).toEqual([["PAID", 80, 80], goods, 0]);
      expect(used()).toEqual([["cn-1", 200, "APPLIED"]]);
    });

    it.each<[string, () => Row[]]>([
      ["a line taken off", () => items().slice(0, 1)],
      ["goods of 50.00 for a line of 80.00", () => [items()[0], GOODS]],
    ])("%s: refused, as the rest would be free credit", async (_n, left) => {
      gone([memo(200)]);
      const code = "INVOICE_TOTAL_BELOW_PAID";
      const said: any = await svc.previewEdit("x", body({ items: left() }), BY);
      expect(said.route).toBe("credit_note"); // how What changes shows this refusal on every invoice
      await expect(save({ items: left() })).rejects.toMatchObject({ response: { code } });
    });
  });
});

it("no way of undoing the check bills a walk-in: such a customer never has a pay-out invoice", async () => {
  for (const kept of Object.keys(CREDIT))
    for (const run of Object.values(UNDO)) {
      w = world({ ...CREDIT[kept], customer: { isWalkIn: true } });
      for (const i of w.t.invoice) i.updatedAt = DAY;
      await tried(run);
      expect(w.t.invoice.filter((i) => i.feeForPaymentId?.startsWith("paid-back:"))).toEqual([]);
    }
});

it.each(Object.keys(KINDS))(
  "a repeat that made no goods invoice is asked to reload, as before: %s",
  async (kind) => {
    seed(kind, "SENT", "none");
    const sent = body({ items: [{ ...GOODS, unitPrice: 300 }] });
    await svc.update("x", sent, BY);
    await expect(svc.update("x", sent, BY)).rejects.toMatchObject({
      response: { code: "INVOICE_STALE" },
    });
  },
);
