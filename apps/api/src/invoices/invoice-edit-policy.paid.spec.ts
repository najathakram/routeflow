import { InvoiceStatus } from "@prisma/client";
import {
  creditByLineOf,
  creditRefusalOf,
  cutsOf,
  invoiceEditDecision,
  type InvoiceEditInputs,
} from "./invoice-edit-policy";
import { lineChangesOf } from "./locked-invoice-edit";

// the send state is its own module's concern; here it is a stub (as in invoice-edit-policy.spec.ts)
jest.mock("./invoice-send-state", () => ({
  sendFieldsFor: jest.fn().mockResolvedValue({ sendState: "unchanged", sendLocked: null }),
}));

/**
 * IF-2a (PR 12, decision record section 6, amended by the section 12 Lens read): the pure decider with the tenant
 * key `invoices.correctIssued`. Red on master: `correctIssued`, `creditByLine`, `uncitedCredit` and
 * `change.lineChanges` do not exist, so PARTIAL and PAID still refuse PAID. Inputs:
 *  - `correctIssued`: the switch, read by the caller from SystemConfig ("true" only); the under-lock read decides.
 *  - `creditByLine`: per invoice line, `{ qty, amount }` already credited (live credit-note items citing it; qty
 *    plus the returned qty) and the credited amount.
 *  - `uncitedCredit`: a live credit note with an item that cites no line, or with no items.
 *  - `change.lineChanges`: per STORED line, `{ qty, subtotal, productChanged }` the save would write (a removed
 *    line is `{ qty: 0, subtotal: 0 }`; the subtotal through `computeLineSubtotal`, rounded).
 */
type Line = { qty: number; subtotal: number; productChanged?: boolean };
const base = (over: Partial<InvoiceEditInputs> & Record<string, unknown> = {}) =>
  ({
    admin: true,
    status: InvoiceStatus.PAID,
    orderId: null,
    payments: { live: 1, confirmed: 1 },
    openRequests: { cash: false, online: false },
    creditAgainst: false,
    hasUnitLine: false,
    correctIssued: true,
    ...over,
  }) as InvoiceEditInputs;
const reasonOf = (i: InvoiceEditInputs, change?: Record<string, unknown>) =>
  invoiceEditDecision(i, change as never).blocked?.reason ?? null;
const decide = (i: InvoiceEditInputs, change?: Record<string, unknown>) =>
  invoiceEditDecision(i, change as never);
const money = (lineChanges?: Record<string, Line>, extra: Record<string, unknown> = {}) => ({
  money: true,
  ...(lineChanges ? { lineChanges } : {}),
  ...extra,
});
const EDIT = { action: "EDIT", blocked: null };
const STORED = [
  { id: "l1", qty: 10, subtotal: 100 },
  { id: "l2", qty: 5, subtotal: 50 },
];

describe("IF-2a: switch on, a PAID or PARTIAL standalone invoice is edited in place", () => {
  it.each([InvoiceStatus.PAID, InvoiceStatus.PARTIAL])("%s, money edit: EDIT", (status) => {
    expect(
      decide(base({ status }), money({ l1: { qty: 13, subtotal: 130 } }, { newTotal: 130 })),
    ).toEqual(EDIT);
  });
  it.each([InvoiceStatus.PAID, InvoiceStatus.PARTIAL])("%s, figure-free save: EDIT", (status) => {
    expect(decide(base({ status }), { money: false })).toEqual(EDIT);
  });
  it("the detail read (no change) offers EDIT", () => {
    expect(decide(base())).toEqual(EDIT);
  });
  it("SENT, VIEWED and OVERDUE answer as before", () => {
    for (const status of [InvoiceStatus.SENT, InvoiceStatus.VIEWED, InvoiceStatus.OVERDUE])
      expect(decide(base({ status, payments: { live: 0, confirmed: 0 } }))).toEqual(EDIT);
  });
});

describe("IF-2a: switch on, every other refusal keeps its reason and order", () => {
  it.each<[string, Record<string, unknown>, Record<string, unknown> | undefined]>([
    ["VOID", { status: InvoiceStatus.VOID }, undefined],
    ["WRITTEN_OFF", { status: InvoiceStatus.WRITTEN_OFF }, undefined],
    ["NOT_ADMIN", { admin: false }, undefined],
    ["PART_OF_ORDER", { orderId: "o1", orderReach: "PART" }, undefined],
    ["ORDER_LINKED", { orderId: "o1", orderReach: "REACHES" }, undefined],
    ["FILED", { filedBlocked: true }, money()],
    ["PAYING_CASH", { openRequests: { cash: true, online: false } }, money()],
    ["PAYING_ONLINE", { openRequests: { cash: false, online: true } }, money()],
    ["PENDING_PAYMENT", { payments: { live: 2, confirmed: 1 } }, money()],
    ["UNIT_LINE", { hasUnitLine: true }, money()],
    ["TOTAL_NOT_FROM_LINES", { totalNotFromLines: true }, money()],
    ["ZERO_TOTAL", {}, money(undefined, { newTotal: 0 })],
  ])("%s", (reason, over, change) => {
    expect(reasonOf(base(over), change)).toBe(reason);
  });
  it("issue date and deposit refuse before the paid check, figure-free or not", () => {
    for (const m of [true, false]) {
      expect(reasonOf(base(), { money: m, issueDateChanged: true })).toBe("ISSUE_DATE");
      expect(reasonOf(base(), { money: m, depositChanged: true })).toBe("DEPOSIT");
    }
  });
  it("a figure-free save on PAID passes the money-only refusals, credit included", () => {
    const all = base({
      filedBlocked: true,
      openRequests: { cash: true, online: true },
      payments: { live: 2, confirmed: 1 },
      hasUnitLine: true,
      creditByLine: { l1: { qty: 2, amount: 20 } },
      uncitedCredit: true,
    });
    expect(decide(all, { money: false })).toEqual(EDIT);
  });
});

describe("IF-2a: switch on, credit is judged per cited line, by quantity, money and product", () => {
  const credited = base({
    status: InvoiceStatus.PARTIAL,
    creditByLine: { l1: { qty: 2, amount: 20 } },
  });
  it("a cited line cut below its credited plus returned quantity: CREDIT", () => {
    expect(
      reasonOf(credited, money({ l1: { qty: 1, subtotal: 10 }, l2: { qty: 5, subtotal: 50 } })),
    ).toBe("CREDIT");
  });
  it("the quantity rule alone: credited {2, 5.00}, the line to 1 at 10.00 (subtotal still above the credit): CREDIT", () => {
    const qtyOnly = base({
      status: InvoiceStatus.PARTIAL,
      creditByLine: { l1: { qty: 2, amount: 5 } },
    });
    // wrong value: EDIT (the amount rule passes: 10.00 >= 5.00; only the quantity rule refuses)
    expect(reasonOf(qtyOnly, money({ l1: { qty: 1, subtotal: 10 } }))).toBe("CREDIT");
  });
  it("a cited line removed outright counts as 0: CREDIT", () => {
    expect(reasonOf(credited, money({ l1: { qty: 0, subtotal: 0 } }))).toBe("CREDIT");
  });
  // W-2601: `lineChanges` are the save's cuts (`cutsOf`), so a staff save that lowers a cited line is refused
  it("a cited line lowered to exactly its credited quantity and amount: CREDIT", () => {
    expect(reasonOf(credited, money({ l1: { qty: 2, subtotal: 20 } }))).toBe("CREDIT");
  });
  it("a cited line raised, or another line changed: EDIT", () => {
    const next = { l1: { qty: 12, subtotal: 120 }, l2: { qty: 1, subtotal: 1 } };
    expect(decide(credited, money(cutsOf(STORED, next)))).toEqual(EDIT);
  });
  it("cited line has 30.00 credited and no credited quantity; subtotal 100.00 to 20.00, quantity kept", () => {
    const amountOnly = base({ creditByLine: { l1: { qty: 0, amount: 30 } } });
    // wrong value: EDIT
    expect(reasonOf(amountOnly, money({ l1: { qty: 10, subtotal: 20 } }))).toBe("CREDIT");
  });
  it("a delivery may lower an amount-only credited line down to the credit, never a staff save", () => {
    const amountOnly = base({ creditByLine: { l1: { qty: 0, amount: 30 } } });
    const change = money({ l1: { qty: 10, subtotal: 30 } });
    expect(creditRefusalOf(amountOnly, change, false)).toBeNull();
    expect(reasonOf(amountOnly, change)).toBe("CREDIT");
  });
  it("a cited line whose product changes, quantity and subtotal kept: CREDIT", () => {
    expect(
      reasonOf(credited, money({ l1: { qty: 10, subtotal: 100, productChanged: true } })),
    ).toBe("CREDIT");
  });
  it("a product change on a line no credit cites: EDIT", () => {
    expect(decide(credited, money({ l2: { qty: 5, subtotal: 50, productChanged: true } }))).toEqual(
      EDIT,
    );
  });
  it("W-2601: a live credit memo that names no line refuses only a save that lowers something", () => {
    const uncited = base({ uncitedCredit: true });
    const raise = money(cutsOf(STORED, { l1: { qty: 12, subtotal: 120 } }), { newTotal: 120 });
    expect(decide(uncited, raise)).toEqual(EDIT);
    expect(decide(uncited, money())).toEqual(EDIT);
    expect(decide(uncited, { money: false })).toEqual(EDIT);
    expect(decide(uncited)).toEqual(EDIT); // the detail read: the screen opens
    expect(reasonOf(uncited, money({ l2: { qty: 4, subtotal: 40 } }))).toBe("CREDIT");
    expect(reasonOf(uncited, money({}, { lowersTotal: true }))).toBe("CREDIT");
  });
  it("CREDIT is judged after PENDING_PAYMENT and before UNIT_LINE", () => {
    const cut = money({ l1: { qty: 1, subtotal: 10 } });
    expect(
      reasonOf(
        base({ creditByLine: { l1: { qty: 2, amount: 20 } }, payments: { live: 2, confirmed: 1 } }),
        cut,
      ),
    ).toBe("PENDING_PAYMENT");
    expect(
      reasonOf(base({ creditByLine: { l1: { qty: 2, amount: 20 } }, hasUnitLine: true }), cut),
    ).toBe("CREDIT");
  });
});

describe("IF-2a: switch off (guard), the decider answers as today", () => {
  const off = (over: Record<string, unknown> = {}) => base({ correctIssued: false, ...over });
  it.each([InvoiceStatus.PAID, InvoiceStatus.PARTIAL])(
    "%s refuses PAID, money or figure-free",
    (status) => {
      expect(reasonOf(off({ status }), money())).toBe("PAID");
      expect(reasonOf(off({ status }), { money: false })).toBe("PAID");
      expect(reasonOf(off({ status }))).toBe("PAID");
    },
  );
  it("a SENT invoice with a confirmed payment still refuses PAID on a money edit", () => {
    expect(reasonOf(off({ status: InvoiceStatus.SENT }), money())).toBe("PAID");
  });
  it("any credit against the invoice still refuses CREDIT, the per-line inputs ignored", () => {
    const sent = off({
      status: InvoiceStatus.SENT,
      payments: { live: 0, confirmed: 0 },
      creditAgainst: true,
      creditByLine: { l1: { qty: 2, amount: 20 } },
    });
    expect(reasonOf(sent, money({ l1: { qty: 12, subtotal: 120 } }))).toBe("CREDIT");
  });
  it("the switch absent is off", () => {
    const { correctIssued: _drop, ...absent } = base() as InvoiceEditInputs & {
      correctIssued?: boolean;
    };
    expect(reasonOf(absent as InvoiceEditInputs, money())).toBe("PAID");
  });
});

describe("IF-2a: credited quantities and money are compared the way the credit headroom counts them", () => {
  it("a credited quantity summed with float drift (0.1 + 0.2) does not refuse a line kept at 0.3", () => {
    const drift = base({ creditByLine: { l1: { qty: 0.1 + 0.2, amount: 3, items: 2 } } });
    // wrong value: CREDIT (0.3 < 0.30000000000000004)
    expect(creditRefusalOf(drift, money({ l1: { qty: 0.3, subtotal: 3 } }), false)).toBeNull();
  });
  it("credits a cent over the line (the headroom's drift allowance) do not refuse; ten cents over do", () => {
    const over = (amount: number) => base({ creditByLine: { l1: { qty: 0, amount, items: 3 } } });
    const change = money({ l1: { qty: 10, subtotal: 10 } });
    expect(creditRefusalOf(over(10.01), change, false)).toBeNull();
    expect(creditRefusalOf(over(10.1), change, false)).toEqual({ lineId: "l1", by: "money" });
  });
  it("creditByLineOf: a return in pieces counts in the line's own unit; credited quantities keep 3 places", async () => {
    const db = {
      creditNote: {
        findMany: jest
          .fn()
          .mockResolvedValue([
            { items: [{ invoiceItemId: "l2", qty: 0.1, amount: 1 }] },
            { items: [{ invoiceItemId: "l2", qty: 0.2, amount: 2 }] },
          ]),
      },
      returnItem: {
        findMany: jest.fn().mockResolvedValue([{ sourceInvoiceItemId: "l1", qty: 12 }]),
      },
      invoiceItem: {
        findMany: jest.fn().mockResolvedValue([
          // a selling-unit line: qty is boxes of 12
          { id: "l1", qty: 10, boxes: null, pieces: null, unitsPerBox: 12, product: null },
          { id: "l2", qty: 1, boxes: null, pieces: null, unitsPerBox: null, product: null },
        ]),
      },
    };
    const out = await creditByLineOf(db, "inv-1", ["l1", "l2"]);
    // wrong values: l1 qty 12 (pieces read as boxes), l2 qty 0.30000000000000004
    expect(out.creditByLine).toEqual({
      l1: { qty: 1, amount: 0, items: 0 },
      l2: { qty: 0.3, amount: 3, items: 2 },
    });
    expect(out.uncitedCredit).toBe(false);
  });
  it("lineChangesOf: an untouched line is left out (its credit is not judged); a dropped line is { 0, 0 }", () => {
    const stored = [
      { id: "l1", productId: "p1" },
      { id: "l2", productId: "p2" },
      { id: "l3", productId: "p3" },
    ];
    const lines = [
      { rowId: "l1", untouched: true, data: { qty: 10, subtotal: 100, productId: "p1" } },
      { rowId: "l2", untouched: false, data: { qty: 4, subtotal: 40.004, productId: "p9" } },
    ];
    // wrong value: l1 judged as { qty: 10, subtotal: 100 }, so drift on it would refuse an edit of l2
    expect(lineChangesOf(stored, lines)).toEqual({
      l2: { qty: 4, subtotal: 40, productChanged: true },
      l3: { qty: 0, subtotal: 0 },
    });
  });
});
