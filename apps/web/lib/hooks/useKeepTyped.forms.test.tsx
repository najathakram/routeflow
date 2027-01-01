import * as React from "react";
import { fireEvent, renderWithProviders, screen, waitFor } from "@/test-utils/render";
import { EditTermsModal } from "@/app/(dashboard)/invoices/[id]/EditTermsModal";
import { EditCreditNoteModal } from "@/app/(dashboard)/credit-notes/[id]/_components/EditCreditNoteModal";
import { SplitInvoiceModal } from "@/app/(dashboard)/orders/_components/SplitInvoiceModal";
import type { Invoice } from "@/lib/api/invoices";
import type { CreditNote } from "@/lib/api/credit-notes";
import { toSplitInvoiceLine } from "@/lib/split-invoice-line";

/**
 * W-3766: the page under an open form is read again (a colleague saves, a socket event lands, the page redraws). What
 * the person typed stays; a field nobody touched shows the server's new value; a fresh open starts from the server.
 */
const mockCreate = jest.fn();
const mockReissue = jest.fn();
jest.mock("next/navigation", () => ({ useRouter: () => ({ push: jest.fn() }) }));
jest.mock("@/lib/api/invoices", () => ({
  ...jest.requireActual("@/lib/api/invoices"),
  useCreatePartialInvoiceFromOrder: () => ({ mutate: mockCreate, isPending: false }),
  useInvoice: (id: string) => ({
    data: id
      ? {
          id,
          items: [
            { id: "a", description: "Field A" },
            { id: "b", description: "Field B" },
          ],
        }
      : undefined,
  }),
}));
jest.mock("@/lib/api/credit-notes", () => ({
  ...jest.requireActual("@/lib/api/credit-notes"),
  useUpdateCreditNote: () => ({ mutateAsync: jest.fn(), isPending: false }),
  useReissueCreditNote: () => ({ mutateAsync: mockReissue, isPending: false }),
  useVoidPreview: () => ({ data: { invoices: [] }, isLoading: false, isError: false }),
}));

/** What the server holds: every form shows two fields, A and B, as the same figures. */
type Server = { a: number; b: number };
const STORED: Server = { a: 30, b: 10 };
type Form = { el: (s: Server, open: boolean) => React.ReactElement; a: Find; b: Find };
type Find = () => HTMLElement;

const terms = (
  s: Server,
  open = true,
  onConfirm = jest.fn(),
  over: Partial<Invoice> = {},
  canChangeTerms = true,
) => (
  <EditTermsModal
    isOpen={open}
    onClose={jest.fn()}
    onConfirm={onConfirm}
    isPending={false}
    canChangeTerms={canChangeTerms}
    invoice={
      {
        id: "inv-1",
        invoiceNumber: "INV-1",
        issueDate: "2027-01-04T00:00:00.000Z",
        dueDate: "2027-02-03T00:00:00.000Z",
        paymentTermsLabel: "Net 30",
        referenceNumber: String(s.a),
        subject: String(s.b),
        ...over,
      } as unknown as Invoice
    }
  />
);
const memo = (over: Partial<CreditNote>, open = true) => (
  <EditCreditNoteModal
    open={open}
    onClose={jest.fn()}
    note={
      {
        id: "cn-1",
        creditNoteNumber: "CN-1",
        customerId: "c-1",
        invoiceId: "inv-1",
        status: "ISSUED",
        amount: 30,
        reason: "10",
        items: [],
        ...over,
      } as unknown as CreditNote
    }
  />
);
const memoLines = (s: Server, open = true) =>
  memo(
    {
      amount: s.a + s.b,
      items: [
        { invoiceItemId: "a", amount: s.a, qty: 1 },
        { invoiceItemId: "b", amount: s.b, qty: 1 },
      ],
    },
    open,
  );
const split = (left: Record<string, number>, open = true) => (
  <SplitInvoiceModal
    isOpen={open}
    onClose={jest.fn()}
    orderId="ord-1"
    orderNumber="ORD-1"
    items={Object.entries(left).map(([id, qty]) =>
      toSplitInvoiceLine(
        { id, qty, invoicedQty: 0, unitPrice: 1, subtotal: qty, product: { unit: "case" } },
        id,
      ),
    )}
  />
);
const nth = (role: string, n: number) => () => screen.getAllByRole(role)[n];

const FORMS: Record<string, Form> = {
  "edit terms": { el: terms, a: nth("textbox", 0), b: nth("textbox", 1) },
  "credit memo by amount": {
    el: (s, open) => memo({ amount: s.a, reason: String(s.b) }, open),
    a: () => screen.getByLabelText("Credit amount"),
    b: () => screen.getByLabelText("Reason (optional)"),
  },
  "credit memo by lines": {
    el: memoLines,
    a: () => screen.getByLabelText("Field A"),
    b: () => screen.getByLabelText("Field B"),
  },
  "split into invoice": { el: split, a: nth("spinbutton", 0), b: nth("spinbutton", 1) },
};

const type = (el: HTMLElement, value: string) => fireEvent.change(el, { target: { value } });
const figure = (el: HTMLElement) => Number((el as HTMLInputElement).value);

// [what happens, typed into A in turn, the server's next answer, A shown, B shown]
const ROWS: [string, string[], Server, number, number][] = [
  ["typed, the server brings the same", ["20"], { a: 30, b: 10 }, 20, 10],
  ["typed, the server brings another A", ["20"], { a: 25, b: 10 }, 20, 10],
  ["typed, the server brings another B", ["20"], { a: 30, b: 12 }, 20, 12],
  ["untouched, the server brings both", [], { a: 25, b: 12 }, 25, 12],
  ["typed and set back", ["20", "30"], { a: 25, b: 10 }, 25, 10],
  ["emptied on purpose", [""], { a: 25, b: 10 }, 0, 10],
];

beforeEach(() => {
  mockCreate.mockReset();
  mockReissue.mockReset();
});

describe.each(Object.entries(FORMS))("W-3766: %s, read again while open", (_name, form) => {
  it.each(ROWS)("%s", (_row, typed, next, a, b) => {
    const { rerender } = renderWithProviders(form.el(STORED, true));
    typed.forEach((v) => type(form.a(), v));
    rerender(form.el(next, true));
    expect([figure(form.a()), figure(form.b())]).toEqual([a, b]);
    // a second read of the same answer changes nothing
    rerender(form.el({ ...next }, true));
    expect([figure(form.a()), figure(form.b())]).toEqual([a, b]);
  });

  it("closed and opened again starts from the server", () => {
    const { rerender } = renderWithProviders(form.el(STORED, true));
    type(form.a(), "20");
    rerender(form.el(STORED, false));
    rerender(form.el({ a: 25, b: 12 }, true));
    expect([figure(form.a()), figure(form.b())]).toEqual([25, 12]);
  });
});

it("edit terms: a save after a read sends the typed reference and the colleague's subject", () => {
  const onConfirm = jest.fn();
  const { rerender } = renderWithProviders(terms(STORED, true, onConfirm));
  fireEvent.change(screen.getByLabelText("Payment terms"), { target: { value: "Net 60" } });
  type(nth("textbox", 0)(), "20");
  rerender(terms({ a: 30, b: 12 }, true, onConfirm));
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  expect(onConfirm).toHaveBeenCalledWith({
    dueDate: "2027-03-05",
    paymentTermsLabel: "Net 60",
    referenceNumber: "20",
    subject: "12",
  });
});

describe("edit terms: the term and its due date, read again while open", () => {
  type Row = {
    stored?: Partial<Invoice>;
    typed: { term?: string; date?: string }[];
    next: Partial<Invoice>;
    held?: boolean;
    shown: [string, string];
    sent: { dueDate?: string; paymentTermsLabel?: string };
  };
  const utc = (day: string) => `${day}T00:00:00.000Z`;
  // stored unless a row says otherwise: issued Jan 4, Net 30, due Feb 3
  const TERM_ROWS: Record<string, Row> = {
    "a picked term follows a moved issue date": {
      typed: [{ term: "Net 60" }],
      next: { issueDate: utc("2027-01-10"), dueDate: utc("2027-02-09") },
      shown: ["2027-03-11", "Net 60"],
      sent: { dueDate: "2027-03-11", paymentTermsLabel: "Net 60" },
    },
    "a picked term keeps its date when a colleague sets another due date": {
      stored: { paymentTermsLabel: "" },
      typed: [{ term: "Net 30" }],
      next: { paymentTermsLabel: "", dueDate: utc("2027-02-20") },
      shown: ["2027-02-03", "Net 30"],
      sent: { dueDate: "2027-02-03", paymentTermsLabel: "Net 30" },
    },
    "the right to change terms ends: the grey fields show what is stored": {
      typed: [{ term: "Net 60" }],
      next: { status: "SENT" },
      held: true,
      shown: ["2027-02-03", "Net 30"],
      sent: {},
    },
    "a date typed after the term stays typed": {
      typed: [{ term: "Net 60" }, { date: "2027-03-20" }],
      next: { issueDate: utc("2027-01-10"), dueDate: utc("2027-02-09") },
      shown: ["2027-03-20", "Net 60"],
      sent: { dueDate: "2027-03-20", paymentTermsLabel: "Net 60" },
    },
    "a date typed back to the stored one is sent beside a new term": {
      typed: [{ term: "Net 60" }, { date: "2027-02-03" }],
      next: {},
      shown: ["2027-02-03", "Net 60"],
      sent: { dueDate: "2027-02-03", paymentTermsLabel: "Net 60" },
    },
    "a term picked and set back follows the server": {
      typed: [{ term: "Net 60" }, { term: "Net 30" }],
      next: { paymentTermsLabel: "Net 45", dueDate: utc("2027-02-18") },
      shown: ["2027-02-18", "Net 45"],
      sent: {},
    },
    "the stored term picked again over a hand-set date is still a choice": {
      stored: { dueDate: utc("2027-03-01") },
      typed: [{ term: "Net 60" }, { term: "Net 30" }],
      next: { paymentTermsLabel: "Net 45", dueDate: utc("2027-02-18") },
      shown: ["2027-02-03", "Net 30"],
      sent: { dueDate: "2027-02-03", paymentTermsLabel: "Net 30" },
    },
    "a term picked and then cleared leaves its date": {
      typed: [{ term: "Net 60" }, { term: "" }],
      next: {},
      shown: ["2027-03-05", ""],
      sent: { dueDate: "2027-03-05", paymentTermsLabel: "" },
    },
  };
  const date = () => screen.getByLabelText("Due date") as HTMLInputElement;
  const term = () => screen.getByLabelText("Payment terms") as HTMLSelectElement;

  it.each(Object.entries(TERM_ROWS))("%s", (_row, { stored, typed, next, held, shown, sent }) => {
    const onConfirm = jest.fn();
    const { rerender } = renderWithProviders(terms(STORED, true, onConfirm, stored));
    typed.forEach((t) =>
      t.date === undefined ? type(term(), t.term ?? "") : type(date(), t.date),
    );
    rerender(terms(STORED, true, onConfirm, next, !held));
    expect([date().value, term().value]).toEqual(shown);
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(onConfirm).toHaveBeenCalledWith({ ...sent, referenceNumber: "30", subject: "10" });
    if (!held) return;
    rerender(terms(STORED, true, onConfirm, next)); // the right is back: the typed term was kept underneath
    expect([date().value, term().value]).toEqual(["2027-03-05", "Net 60"]);
  });

  it("an unfinished custom term never holds Save once the terms are grey", () => {
    const onConfirm = jest.fn();
    const { rerender } = renderWithProviders(terms(STORED, true, onConfirm));
    fireEvent.change(term(), { target: { value: "__custom__" } });
    type(screen.getByLabelText("Number of days"), "400");
    fireEvent.blur(screen.getByLabelText("Number of days"));
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    rerender(terms(STORED, true, onConfirm, { status: "SENT" }, false));
    expect(term().value).toBe("Net 30");
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(onConfirm).toHaveBeenCalledWith({ referenceNumber: "30", subject: "10" });
  });
});

describe("credit memo: the confirm step and the send key last from open to close", () => {
  const send = async () => {
    const calls = mockReissue.mock.calls.length;
    fireEvent.click(screen.getByRole("button", { name: "Void and issue new" }));
    await waitFor(() => expect(mockReissue).toHaveBeenCalledTimes(calls + 1));
    return mockReissue.mock.calls[calls][0] as { idempotencyKey: string; amount: number };
  };
  const toConfirm = async () =>
    fireEvent.click(await screen.findByRole("button", { name: "Continue" }));

  it("a read before the send and a read while it runs keep both; a new open makes a new key", async () => {
    let fail: (e: Error) => void = () => undefined;
    mockReissue.mockImplementation(() => new Promise((_ok, no) => (fail = no)));
    const { rerender } = renderWithProviders(memo({}));
    type(screen.getByLabelText("Credit amount"), "20");
    await toConfirm();
    rerender(memo({}));
    expect(screen.getByTestId("reissue-confirm-text")).toHaveTextContent("$20.00");

    const first = await send();
    rerender(memo({}));
    expect(screen.getByTestId("reissue-confirm-text")).toHaveTextContent("$20.00");
    fail(new Error("offline"));
    await toConfirm();
    const retry = await send();
    expect(retry).toEqual(first);
    expect(first.amount).toBe(20);

    rerender(memo({}, false));
    rerender(memo({}));
    type(screen.getByLabelText("Credit amount"), "20");
    await toConfirm();
    expect((await send()).idempotencyKey).not.toBe(first.idempotencyKey);
  });

  it("a read between two tries keeps the key", async () => {
    mockReissue.mockRejectedValue(new Error("offline"));
    const { rerender } = renderWithProviders(memo({}));
    type(screen.getByLabelText("Credit amount"), "20");
    await toConfirm();
    const first = await send();
    await screen.findByLabelText("Credit amount");
    rerender(memo({}));
    type(screen.getByLabelText("Credit amount"), "20");
    await toConfirm();
    expect((await send()).idempotencyKey).toBe(first.idempotencyKey);
  });
});

describe("split into invoice: a typed count against what is left", () => {
  const [first, second] = [nth("spinbutton", 0), nth("spinbutton", 1)];
  const note = () => screen.queryByText(/left to invoice/)?.textContent ?? null;

  it("is lowered with the note when less is left, posts the lowered count, and comes back", () => {
    const { rerender } = renderWithProviders(split({ a: 30, b: 10 }));
    type(first(), "20");
    rerender(split({ a: 15, b: 10 }));
    expect([figure(first()), figure(second()), note()]).toEqual([
      15,
      10,
      "Only 15 cases left to invoice",
    ]);
    fireEvent.click(screen.getByRole("button", { name: "Create invoice" }));
    expect(mockCreate.mock.calls[0][0].items).toEqual([
      { orderItemId: "a", qty: 15 },
      { orderItemId: "b", qty: 10 },
    ]);
    rerender(split({ a: 40, b: 10 }));
    expect([figure(first()), note()]).toEqual([20, null]);
  });

  it("a line added is filled, a line gone leaves, and the typed count stays", () => {
    const { rerender } = renderWithProviders(split({ a: 30, b: 10 }));
    type(first(), "20");
    rerender(split({ a: 30, c: 7 }));
    expect([figure(first()), figure(second())]).toEqual([20, 7]);
    expect(screen.getAllByRole("spinbutton")).toHaveLength(2);
  });

  it("the due date and the issue tick stay through a read and clear on a new open", () => {
    const { rerender } = renderWithProviders(split({ a: 30 }));
    const seen = () => [
      (screen.getByLabelText("Due date") as HTMLInputElement).value,
      (screen.getByRole("checkbox") as HTMLInputElement).checked,
    ];
    type(screen.getByLabelText("Due date"), "2027-03-05");
    fireEvent.click(screen.getByRole("checkbox"));
    rerender(split({ a: 25 }));
    expect(seen()).toEqual(["2027-03-05", true]);
    rerender(split({ a: 25 }, false));
    rerender(split({ a: 25 }));
    expect(seen()).toEqual(["", false]);
  });
});
