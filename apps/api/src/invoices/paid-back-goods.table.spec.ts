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
import { buildInvoicesService } from "./testing/kept-credit-db-fixture";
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
const MONEY: Record<string, Row[]> = {
  none: [],
  cash: [{ amount: 200, method: "CASH" }],
  someCash: [{ amount: 120, method: "CASH" }],
  check: [check(200)],
  bounced: [check(200, { status: "VOID", checkStatus: "BOUNCED" })],
  waiting: [check(200, { status: "DRAFT" })],
  cashWaiting: [{ amount: 120, method: "CASH" }, check(80, { status: "DRAFT" })],
  credit: [{ amount: 200, method: "ADVANCE", advancePaymentId: "ap-1" }],
  memo: [{ amount: 200, method: "CREDIT_NOTE" }],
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
  });
});
withDiscountCutover();
beforeEach(() => {
  jest.spyOn(counterPay, "voidScope").mockResolvedValue(null as any);
});
afterEach(() => jest.restoreAllMocks());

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
  for (const [i, p] of MONEY[money].entries())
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
const swapped = () => [items()[0], { ...GOODS, unitPrice: 80 }];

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
};
/** Money down, one group for each of STATES across, one letter for each of DOORS. Every kind had the same answers. */
const BEFORE: Record<string, string> = {
  none: "sssssssss---s sssssssss---s sssssssss---s sssssssss---s sssssssss---s VVVVVVVVV---s WWWWWWWWW---s",
  cash: "sssssBBss--ss sssssssss--ss sssssssss--ss sssssssss--ss sssssssss--ss VVVVVVVVV--4s WWWWWWWWW--Ls",
  someCash:
    "ssssssBss--ss sssssssss--ss sssssssss--ss sssssssss--ss sssssssss--ss VVVVVVVVV--4s WWWWWWWWW--Ls",
  check:
    "sssssBBsss-ss ssssssssss-ss ssssssssss-ss ssssssssss-ss ssssssssss-ss VVVVVVVVVs-4s WWWWWWWWWL-Ls",
  bounced:
    "sssssssss4--s sssssssss4--s sssssssss4--s sssssssss4--s sssssssss4--s VVVVVVVVV4--s WWWWWWWWW4--s",
  waiting:
    "sssssssssss-s sPsPsPPPsss-s sPsPsPPPsss-s sPsPsPPPsss-s sPsPsPPPsss-s VVVVVVVVVs4-s WWWWWWWWWLL-s",
  cashWaiting:
    "ssssssBssssss sPsPsPBPsssss sPsPsPBPsssss sPsPsPBPsssss sPsPsPBPsssss VVVVVVVVVs44s WWWWWWWWWLLLs",
  credit:
    "sssssBBss--ss sssssBBss--ss sssssBBss--ss sssssBBss--ss sssssBBss--ss VVVVVVVVV--4s WWWWWWWWW--Ls",
  memo: "sssssBBss--4s sssssBBss--4s sssssBBss--4s sssssBBss--4s sssssBBss--4s VVVVVVVVV--4s WWWWWWWWW--Ls",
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

const credit = () => w.t.advancePayment.reduce((s, a) => roundMoney(s + a.balance), 0);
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
  }, 120_000);

  it("what saved or showed before still does", () => {
    expect(cells).toHaveLength(5 * 7 * 9 * 13);
    expect(cells.filter((c) => c.before === "s" && c.now !== "s")).toEqual([]);
  });

  it("the only other answers are the pay-out's own: a payment still to clear stops no save", () => {
    const changed = cells.filter((c) => c.before !== c.now);
    expect(changed.filter((c) => !isPaidOut(c))).toEqual([]);
    expect(changed.filter((c) => !/aiting$/.test(c.at))).toEqual([]);
    expect(
      [...new Set(changed.map((c) => c.door + ": " + c.before + " to " + c.now))].sort(),
    ).toEqual([
      "What changes, goods added: P to s",
      "a line removed: P to s",
      "a shipping fee alone: P to s",
      "every line replaced: B to P", // refused both ways; now for the reason that holds
      "goods added: P to s",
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

/** RED until applied credit follows cash: what the smaller pay-out invoice no longer needs is free again. */
describe("a pay-out line swapped for goods while customer credit is on the invoice", () => {
  const CREDIT_ROW = { method: "ADVANCE", advancePaymentId: "ap-1" };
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
  /** [status, total, paid] of the pay-out invoice; [total, paid] of each goods invoice; the credit free. */
  const says = () => {
    const x = w.t.invoice.find((i) => i.id === "x")!;
    const goods = w.t.invoice.filter((i) => i.id !== "x" && i.id !== "inv-a");
    return [[x.status, x.total, paidOn("x")], goods.map((i) => [i.total, paidOn(i.id)]), credit()];
  };
  const DONE = [["PAID", 120, 120], [[80, 0]], 80];

  it.each([
    ["credit only", [{ amount: 200, ...CREDIT_ROW }]],
    [
      "credit 100.00 and cash 100.00",
      [
        { amount: 100, ...CREDIT_ROW },
        { amount: 100, method: "CASH" },
      ],
    ],
    [
      "credit 150.00, more than the smaller invoice, and cash 50.00",
      [
        { amount: 150, ...CREDIT_ROW },
        { amount: 50, method: "CASH" },
      ],
    ],
  ])("%s", async (_n, rows) => {
    start(rows);
    await save({ items: swapped() });
    expect(says()).toEqual(DONE);
  });

  it("the swap done twice", async () => {
    start([{ amount: 200, ...CREDIT_ROW }], true);
    const swap = (id: string, unitPrice: number) =>
      save({ items: [...items().filter((l) => l.id !== id), { ...GOODS, unitPrice }] });
    await swap("l-1", 80);
    await swap("l-2", 40);
    expect(says()).toEqual([
      ["PAID", 80, 80],
      [
        [80, 0],
        [40, 0],
      ],
      120,
    ]);
  });

  it("the same save sent twice", async () => {
    start([{ amount: 200, ...CREDIT_ROW }]);
    const sent = body({ items: swapped() });
    await svc.update("x", sent, BY);
    await svc.update("x", sent, BY);
    expect(says()).toEqual(DONE);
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
