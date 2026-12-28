import * as React from "react";
import { render, screen } from "@testing-library/react";
import { fmtDate } from "@/lib/formatting";
import type { Invoice } from "@/lib/api/invoices";
import { alreadyReturned, InvoiceReturns } from "./InvoiceReturns";
import type { Return } from "@/lib/api/returns";

/** W-3140: the returns of this invoice's sale, read only, on paid and unpaid invoices alike. */
let mockReturns: unknown[] | undefined = [];
let mockMemo: unknown;
let mockDenied: string[] = [];
let mockOff: string[] = [];
let mockRead: Record<string, boolean> = {}; // the list read's own state: loading again, failed, offline
const mockMemoRead = jest.fn();
const mockReturnsRead = jest.fn();
const mockFlagRead = jest.fn();
jest.mock("@/lib/api/returns", () => ({
  useReturns: (params: unknown, options: { enabled: boolean }) => {
    mockReturnsRead(params, options);
    return {
      data: options.enabled && mockReturns ? { data: mockReturns } : undefined,
      ...mockRead,
    };
  },
}));
jest.mock("@/lib/api/credit-notes", () => ({
  ...jest.requireActual("@/lib/api/credit-notes"),
  useCreditNote: (id: string) => {
    mockMemoRead(id);
    return { data: id ? mockMemo : undefined };
  },
}));
jest.mock("@/lib/auth-context", () => ({ useAuth: () => ({ user: { role: "OPERATOR" } }) }));
jest.mock("@/lib/api/my-permissions", () => ({
  useDeniedGroupsState: () => ({ denied: mockDenied, pending: false }),
}));
jest.mock("@/lib/api/plan-flags", () => ({
  usePlanFlag: (flag: string) => {
    mockFlagRead(flag);
    return { enabled: !mockOff.includes(flag), resolved: true, failed: false };
  },
}));

const day = "2026-12-26T12:00:00.000Z";
const ret = (over: Record<string, unknown> = {}) => ({
  id: "r1",
  returnNumber: "RET-1",
  createdAt: day,
  status: "REFUNDED",
  items: [{ qty: 2 }],
  refundAmount: "20",
  refundMethod: "EXTERNAL_REFUND",
  refundTender: "CASH",
  refundedAt: day,
  ...over,
});
const credit = (over: Record<string, unknown> = {}) =>
  ret({ refundMethod: "CREDIT_NOTE", refundTender: null, creditNoteId: "cn1", ...over });
const memo = (amountUsed: number, uses: unknown[], status = "ISSUED") => ({
  amount: 20,
  amountUsed,
  status,
  uses,
});
const use = { invoiceId: "inv-1", invoiceNumber: "INV-1", amount: 20, status: "LIVE" };
const card = (id = "inv-1") =>
  render(<InvoiceReturns invoice={{ id, orderId: "o1" } as unknown as Invoice} />);
const rows = () => screen.getAllByTestId("invoice-return-row").map((r) => r.textContent);
const line = (money: string) => `${fmtDate(day)} · #RET-1 · 2 pcs · ${money}`;

beforeEach(() => {
  jest.clearAllMocks();
  mockReturns = [];
  mockMemo = undefined;
  mockDenied = [];
  mockOff = [];
  mockRead = {};
});

it("paid, refunded in cash: the line, with the return as a link", () => {
  mockReturns = [ret()];
  card();
  expect(rows()).toEqual([line("$20.00 refunded in cash")]);
  expect(screen.getByRole("link", { name: "#RET-1" })).toHaveAttribute("href", "/returns/r1");
  expect(mockReturnsRead).toHaveBeenCalledWith(
    { orderId: "o1", kind: "ALL", limit: 50 },
    { enabled: true },
  );
});

it("paid, store credit", () => {
  mockReturns = [credit()];
  mockMemo = memo(0, []);
  card();
  expect(rows()).toEqual([line("$20.00 left as credit")]);
});

it("unpaid, the credit came off this invoice", () => {
  mockReturns = [credit()];
  mockMemo = memo(20, [use]);
  card();
  expect(rows()).toEqual([line("$20.00 came off this invoice")]);
});

it.each([
  [
    "a part used here",
    20,
    [{ ...use, amount: 8 }],
    12,
    "$8.00 came off this invoice, $12.00 paid out",
  ],
  ["all of it", 20, [], 20, "$20.00 paid out"],
  ["the rest still open", 5, [], 5, "$5.00 paid out, $15.00 left as credit"],
])(
  "a memo paid out in cash names that money too: %s",
  (_name, amountUsed, uses, paidOut, words) => {
    mockReturns = [credit()];
    mockMemo = { ...memo(amountUsed, uses), paidOut };
    card();
    expect(rows()).toEqual([line(words)]);
  },
);

it("undone: marked Cancelled, no money, and the form does not count it", () => {
  mockReturns = [credit({ status: "CANCELLED" })];
  card();
  expect(rows()).toEqual([line("Cancelled")]);
  expect(alreadyReturned(mockReturns as Return[])).toBe("");
});

it("two invoices: each shows the same line, and only one of them says the money is its own", () => {
  mockReturns = [credit()];
  mockMemo = memo(20, [use]);
  const first = card("inv-1");
  expect(rows()).toEqual([line("$20.00 came off this invoice")]);
  first.unmount();
  card("inv-2");
  expect(rows()).toEqual([line("$20.00 came off INV-1")]);
  expect(screen.getByText(/every invoice of the sale shows the same lines/)).toBeInTheDocument();
});

// a row that comes and goes must not read the flag: after a failed read, each new reader refetches, the card
// hides while it loads, the row unmounts, and it loops for ever (seen on a local stack)
it("the card itself reads the credit memo flag, before any row exists", () => {
  card();
  expect(mockFlagRead).toHaveBeenCalledWith("flag.credit_notes");
});

it("no return: no card", () => {
  const { container } = card();
  expect(container).toBeEmptyDOMElement();
});

it.each([
  ["without credit memo access", () => (mockDenied = ["FINANCE"])],
  ["without orders access", () => (mockDenied = ["ORDERS"])],
  ["when the returns read fails", () => (mockReturns = undefined)],
])("%s: no card, no error box, no memo read", (_name, arrange) => {
  mockReturns = [credit()];
  arrange();
  const { container } = card();
  expect(container).toBeEmptyDOMElement();
  expect(mockMemoRead).not.toHaveBeenCalledWith("cn1");
});

it("a plan without credit memos: the memo is not asked for", () => {
  mockOff = ["flag.credit_notes"];
  mockReturns = [credit()];
  card();
  expect(rows()).toEqual([line("$20.00 credited")]);
  expect(mockMemoRead).not.toHaveBeenCalledWith("cn1");
});

it("a refund not paid out yet says so", () => {
  mockReturns = [ret({ status: "RECEIVED", refundedAt: null })];
  card();
  expect(rows()).toEqual([line("$20.00 refund not recorded yet")]);
});

// the server sends no amount for a refund that waits, only the split it stored at the save
const waiting = () =>
  ret({
    kind: "INLINE",
    status: "RECEIVED",
    refundedAt: null,
    refundTender: null,
    refundAmount: null,
    creditSubtotal: "18.5",
    creditTax: "1.5",
    creditCategoryTax: "0",
  });
it.each([
  ["is loading again", { isFetching: true }],
  ["failed to load again", { isError: true }],
  ["waits for the connection", { isPaused: true }],
])("a refund is never 'not recorded yet' while the list %s", (_name, read) => {
  mockReturns = [waiting()];
  const { unmount } = card();
  expect(rows()).toEqual([line("$20.00 refund not recorded yet")]);
  unmount();
  mockRead = read;
  card();
  expect(rows()).toEqual([line("$20.00 refund")]);
  expect(alreadyReturned(mockReturns as Return[], false)).toMatch(/, \$20\.00 refund\.$/);
});

const noMemo = (creditSubtotal: string) =>
  ret({
    kind: "INLINE",
    status: "RECEIVED",
    refundMethod: null,
    refundTender: null,
    refundedAt: null,
    refundAmount: null,
    creditSubtotal,
    creditTax: "0",
    creditCategoryTax: "0",
  });
it("a return worth 0.00 reads 'no credit', on the card and in the sentence", () => {
  mockReturns = [noMemo("0")];
  card();
  expect(rows()).toEqual([line("no credit")]);
  expect(alreadyReturned(mockReturns as Return[])).toMatch(/, no credit\.$/);
});

it("a return worth money whose credit was never made is not called 'no credit'", () => {
  mockReturns = [noMemo("20")];
  card();
  expect(rows()).toEqual([line("received")]);
});

const sold = (unitLabel: string, qty: number, name?: string) => ({
  qty,
  product: name ? { name } : undefined,
  line: { unitLabel, unitsPerBox: 1, boxes: null, pieces: null, qty: 10 },
});
it.each([
  ["cases", [sold("Case", 2)], "2 Cases"],
  [
    "cases and pieces mixed",
    [{ qty: 25, line: { unitLabel: "Case", unitsPerBox: 10, boxes: 4, pieces: 0, qty: 40 } }],
    "25 pcs (2 Cases + 5 pcs)",
  ],
  ["a unit sold by itself", [sold("Case", 1)], "1 Case"],
  [
    "two units in one return",
    [sold("Case", 2, "Syrup"), sold("Bag", 3, "Ice")],
    "Syrup 2 Cases, Ice 3 Bags",
  ],
])("the quantity is said as sold: %s", (_name, items, words) => {
  mockReturns = [ret({ kind: "STANDARD", items })];
  card();
  expect(rows()).toEqual([`${fmtDate(day)} · #RET-1 · ${words} · $20.00 refunded in cash`]);
  expect(alreadyReturned(mockReturns as Return[])).toContain(`${words} on `);
});

it("a void memo under a live return is not credit the customer has", () => {
  mockReturns = [credit()];
  mockMemo = memo(0, [], "VOID");
  card();
  expect(rows()).toEqual([line("$20.00 credited, credit memo voided")]);
});

it("two products in one return are each named", () => {
  mockReturns = [
    ret({
      kind: "INLINE",
      items: [
        { qty: 3, product: { name: "Large", parent: { name: "Widget" } } },
        { qty: 1, product: { name: "Gadget" } },
      ],
    }),
  ];
  card();
  const words = "Widget - Large 3 pcs, Gadget 1 pcs";
  expect(rows()).toEqual([`${fmtDate(day)} · #RET-1 · ${words} · $20.00 refunded in cash`]);
  expect(alreadyReturned(mockReturns as Return[])).toContain(`${words} on `);
});

// one product stored as two parts of a return reads as one count; another unit of it stays apart
const cola = (qty: number, unitLabel?: string) => ({
  qty,
  productId: "p1",
  product: { name: "Cola" },
  line: unitLabel ? { unitLabel, unitsPerBox: 1, boxes: null, pieces: null } : undefined,
});
const parts = () => [ret({ kind: "INLINE", items: [cola(5), cola(2), cola(1, "Case")] })];

it("the card adds up one product's parts per unit", () => {
  mockReturns = parts();
  card();
  expect(rows()[0]).toContain("· Cola 7 pcs, Cola 1 Case ·");
});

// as the server answers: the billed part names its order line, the never billed part has none
const part = (qty: number, line: unknown) => ({
  qty,
  productId: "p1",
  product: { name: "Cola" },
  line,
});
const plain = { unitLabel: null, unitsPerBox: null, boxes: null, pieces: null, qty: 10 };
const cases = { unitLabel: "Case", unitsPerBox: 10, boxes: 4, pieces: 0, qty: 40 };
it.each([
  ["the billed part first", [part(6, plain), part(4, null)], "Cola 10 pcs"],
  ["the never billed part first", [part(4, null), part(6, plain)], "Cola 10 pcs"],
  [
    "sold in cases, a part in pieces stays its own count",
    [part(20, cases), part(5, null)],
    "Cola 20 pcs (2 Cases), Cola 5 pcs",
  ],
  [
    "one line of cases in two parts",
    [part(20, cases), part(5, cases)],
    "Cola 25 pcs (2 Cases + 5 pcs)",
  ],
])("a bill cut before the return: %s", (_name, items, words) => {
  mockReturns = [ret({ kind: "INLINE", items })];
  card();
  expect(rows()[0]).toContain(`· ${words} ·`);
  expect(alreadyReturned(mockReturns as Return[])).toContain(` ${words} on `);
});

it.each(["PENDING", "APPROVED", "IN_TRANSIT"])(
  "a return only asked for (%s) has not come back: the sentence says so",
  (status) => {
    const open = { status, refundMethod: null, refundedAt: null };
    mockReturns = [ret(open)];
    card();
    expect(rows()).toHaveLength(1);
    const said = (list: unknown[]) => alreadyReturned(list as Return[]);
    expect(said(mockReturns)).toBe(" Asked for, not back yet: 2 pcs.");
    expect(said([ret(open), ret(), ret({ ...open, items: [{ qty: 3 }] })])).toBe(
      ` Already returned: 2 pcs on ${fmtDate(day)}, $20.00 refunded. Asked for, not back yet: 2 pcs; 3 pcs.`,
    );
  },
);

it("the sentence adds up one product's parts per unit", () => {
  expect(alreadyReturned(parts() as unknown as Return[])).toContain(" Cola 7 pcs, Cola 1 Case on ");
});
