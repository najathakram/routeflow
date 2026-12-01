import { InvoiceStatus } from "@prisma/client";
import { invoiceEditDecision, type InvoiceEditInputs } from "./invoice-edit-policy";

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
  it("a cited line removed outright counts as 0: CREDIT", () => {
    expect(reasonOf(credited, money({ l1: { qty: 0, subtotal: 0 } }))).toBe("CREDIT");
  });
  it("a cited line kept at exactly its credited quantity and amount: EDIT", () => {
    expect(decide(credited, money({ l1: { qty: 2, subtotal: 20 } }))).toEqual(EDIT);
  });
  it("a cited line raised, or another line changed: EDIT", () => {
    expect(
      decide(credited, money({ l1: { qty: 12, subtotal: 120 }, l2: { qty: 1, subtotal: 1 } })),
    ).toEqual(EDIT);
  });
  it("cited line has 30.00 credited and no credited quantity; subtotal 100.00 to 20.00, quantity kept", () => {
    const amountOnly = base({ creditByLine: { l1: { qty: 0, amount: 30 } } });
    // wrong value: EDIT
    expect(reasonOf(amountOnly, money({ l1: { qty: 10, subtotal: 20 } }))).toBe("CREDIT");
  });
  it("an amount-only credit with the new subtotal at or above it: EDIT", () => {
    const amountOnly = base({ creditByLine: { l1: { qty: 0, amount: 30 } } });
    expect(decide(amountOnly, money({ l1: { qty: 10, subtotal: 30 } }))).toEqual(EDIT);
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
  it("a live credit note that cites no line, or has no items, refuses any money edit (answer Q1)", () => {
    expect(reasonOf(base({ uncitedCredit: true }), money({ l1: { qty: 12, subtotal: 120 } }))).toBe(
      "CREDIT",
    );
    expect(decide(base({ uncitedCredit: true }), { money: false })).toEqual(EDIT);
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
