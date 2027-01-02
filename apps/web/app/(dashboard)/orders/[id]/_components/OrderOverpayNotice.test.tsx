import * as React from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { EXCESS_HOLD_SENTENCES, EXCESS_HOLD_VALUES, PAYMENTS_CHANGED } from "@routeflow/types";

let mockHasAddon = true;
jest.mock("@/lib/api/tobacco", () => ({ useHasAddon: () => mockHasAddon }));
jest.mock("../../../returns/_components/RecordInlineReturnDialog", () => ({
  RecordInlineReturnDialog: (p: { open: boolean; orderId?: string }) =>
    p.open ? <div data-testid="return-dialog">{p.orderId}</div> : null,
}));

import { useOrderOverpayGuard } from "./OrderOverpayNotice";

const err = {
  response: {
    status: 409,
    data: { code: "ORDER_EDIT_WOULD_OVERPAY", message: "RAW SERVER TEXT", excess: 20 },
  },
};

function Harness({ error, editing = true }: { error: unknown; editing?: boolean }) {
  const guard = useOrderOverpayGuard(
    {
      id: "o1",
      customerId: "c1",
      customer: { businessName: "Acme" },
    },
    editing,
  );
  return (
    <div>
      <button onClick={() => guard.capture(error)}>go</button>
      {guard.node}
    </div>
  );
}

describe("useOrderOverpayGuard", () => {
  // Row 313: the notice renders near the line items, far above Save on a long order, so a refused save looked like
  // nothing happened. On a new refusal it scrolls into view and takes focus (role="alert" alone is not enough).
  it("row 313: a refusal scrolls the notice into view and moves focus to it", () => {
    const scroll = jest.fn();
    const original = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = scroll;
    try {
      render(<Harness error={err} />);
      fireEvent.click(screen.getByText("go"));
      const notice = screen.getByTestId("order-overpay-notice");
      expect(scroll).toHaveBeenCalledWith({ block: "center", behavior: "smooth" });
      expect(scroll.mock.contexts[0]).toBe(notice);
      expect(document.activeElement).toBe(notice);
      expect(notice).toHaveAttribute("tabindex", "-1");
    } finally {
      Element.prototype.scrollIntoView = original;
    }
  });
  it("row 313 (#3721 review): a SECOND refusal, with the notice already up, scrolls it back into view", () => {
    const scroll = jest.fn();
    const original = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = scroll;
    try {
      render(<Harness error={err} />);
      fireEvent.click(screen.getByText("go"));
      (document.activeElement as HTMLElement | null)?.blur();
      fireEvent.click(screen.getByText("go"));
      expect(scroll).toHaveBeenCalledTimes(2);
      expect(document.activeElement).toBe(screen.getByTestId("order-overpay-notice"));
    } finally {
      Element.prototype.scrollIntoView = original;
    }
  });

  it("captures the 409, shows fixed copy and opens the return flow", () => {
    render(<Harness error={err} />);
    fireEvent.click(screen.getByText("go"));
    const notice = screen.getByTestId("order-overpay-notice");
    expect(notice).toHaveTextContent("$20.00");
    expect(notice).not.toHaveTextContent("RAW SERVER TEXT");
    fireEvent.click(screen.getByRole("button", { name: "Record a return" }));
    expect(screen.getByTestId("return-dialog")).toHaveTextContent("o1");
  });
  it("without the inline-returns add-on the copy and the button drop Record a return", () => {
    mockHasAddon = false;
    render(<Harness error={err} />);
    fireEvent.click(screen.getByText("go"));
    expect(screen.getByTestId("order-overpay-notice")).not.toHaveTextContent(/return/i);
    expect(screen.queryByRole("button", { name: "Record a return" })).toBeNull();
    mockHasAddon = true;
  });
  it("ignores other errors", () => {
    render(<Harness error={{ response: { status: 409, data: { code: "X" } } }} />);
    fireEvent.click(screen.getByText("go"));
    expect(screen.queryByTestId("order-overpay-notice")).toBeNull();
  });
  it("Record a return and Dismiss are 44 px touch targets (jsdom has no layout, so the size class is asserted)", () => {
    render(<Harness error={err} />);
    fireEvent.click(screen.getByText("go"));
    for (const name of ["Record a return", "Dismiss"]) {
      expect(screen.getByRole("button", { name }).className).toMatch(/\bh-11\b/);
    }
  });
  it("leaving edit mode clears a shown notice, and its return dialog", () => {
    const { rerender } = render(<Harness error={err} editing />);
    fireEvent.click(screen.getByText("go"));
    fireEvent.click(screen.getByRole("button", { name: "Record a return" }));
    expect(screen.getByTestId("order-overpay-notice")).toBeInTheDocument();
    rerender(<Harness error={err} editing={false} />);
    expect(screen.queryByTestId("order-overpay-notice")).toBeNull();
    expect(screen.queryByTestId("return-dialog")).toBeNull();
    // and coming back to edit mode does not resurrect it
    rerender(<Harness error={err} editing />);
    expect(screen.queryByTestId("order-overpay-notice")).toBeNull();
  });
});

describe("REG-B1595 C4: the below-credit notice (409 ORDER_EDIT_BELOW_CREDIT)", () => {
  const below = {
    response: {
      status: 409,
      data: {
        code: "ORDER_EDIT_BELOW_CREDIT",
        message: "RAW SERVER TEXT",
        invoiceId: "inv-1",
        creditNoteId: "cn-1",
        productName: "Acme Cola",
        by: "qty",
        credited: { qty: 4, amount: 40 },
        next: { qty: 3, subtotal: 30 },
      },
    },
  };
  it("names the line and the lowest it can go, with a link that opens the credit note", () => {
    render(<Harness error={below} />);
    fireEvent.click(screen.getByText("go"));
    const notice = screen.getByTestId("order-below-credit-notice");
    expect(notice).toHaveTextContent("Acme Cola");
    expect(notice).toHaveTextContent("below 4");
    expect(notice).not.toHaveTextContent("RAW SERVER TEXT");
    expect(screen.getByRole("link", { name: "Open the credit memo" })).toHaveAttribute(
      "href",
      "/credit-notes/cn-1",
    );
    expect(screen.queryByTestId("order-overpay-notice")).toBeNull();
  });
  it("Dismiss clears it, and leaving edit mode clears it", () => {
    const { rerender } = render(<Harness error={below} />);
    fireEvent.click(screen.getByText("go"));
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByTestId("order-below-credit-notice")).toBeNull();
    fireEvent.click(screen.getByText("go"));
    rerender(<Harness error={below} editing={false} />);
    expect(screen.queryByTestId("order-below-credit-notice")).toBeNull();
  });
});

describe("W-3624: an edit that would empty the invoice (409 ORDER_EDIT_EMPTIES_INVOICE)", () => {
  const two = [
    { id: "i1", status: "SENT", invoiceNumber: "INV-1" },
    { id: "i2", status: "SENT", invoiceNumber: "INV-2" },
  ];
  const empties = (invoiceNumber?: string) => ({
    response: {
      status: 409,
      data: { code: "ORDER_EDIT_EMPTIES_INVOICE", message: "RAW SERVER TEXT", invoiceNumber },
    },
  });
  function Guard({ error, invoices }: { error: unknown; invoices: typeof two }) {
    const guard = useOrderOverpayGuard({ id: "o1", customerId: "c1", invoices });
    return (
      <div>
        <button onClick={() => guard.capture(error)}>go</button>
        <output>{String(guard.ownsToast(error))}</output>
        {guard.node}
      </div>
    );
  }
  const go = (error: unknown, invoices: typeof two) => {
    render(<Guard error={error} invoices={invoices} />);
    fireEvent.click(screen.getByText("go"));
  };

  it.each<[string, string | undefined, typeof two, string]>([
    ["the named one of two", "INV-2", two, "/invoices/i2"],
    [
      "the only live one, unnamed",
      undefined,
      [{ ...two[0], status: "VOID" }, two[1]],
      "/invoices/i2",
    ],
  ])("%s: one notice with its link, no toast", (_name, number, invoices, href) => {
    go(empties(number), invoices);
    const notice = screen.getByRole("alert");
    expect(notice).toHaveTextContent(
      "This would leave the invoice with nothing on it. To bill nothing for this order, open the invoice and void it.",
    );
    expect(notice).not.toHaveTextContent("RAW SERVER TEXT");
    expect(screen.getByRole("link", { name: "Open the invoice" })).toHaveAttribute("href", href);
    expect(screen.getByRole("status")).toHaveTextContent("true");
  });

  it.each<[string, string | undefined]>([
    ["a number not on the order", "INV-9"],
    ["no number, two live", undefined],
  ])("%s: no notice, today's toast", (_name, number) => {
    go(empties(number), two);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByRole("status")).toHaveTextContent("false");
  });
});

describe("W-3353: a lower price on a paid invoice asks credit, or fix the payment", () => {
  const correctPayment = { invoiceId: "inv-1", paymentId: "pay-1", from: 100, to: 80 };
  const figures = { code: "ORDER_EDIT_WOULD_OVERPAY", paid: 100, projectedTotal: 80, excess: 20 };
  const refused = (choices: object, more: object = {}, sentBody?: object) => ({
    ...(sentBody ? { config: { data: JSON.stringify(sentBody) } } : {}),
    response: { status: 409, data: { ...figures, ...more, choices } },
  });
  const both = refused({ credit: 20, correctPayment });
  const creditOnly = refused({ credit: 20, whyNot: "This payment was made online." });
  const BODY = { id: "o1", items: [{ id: "li-1", unitPrice: 8 }], expectedRevisionNumber: 3 };
  const sent = jest.fn();

  /** The page: its save spreads `ack(body)` into the body, as orders/[id]/page.tsx does. */
  function Page({ errors, body = BODY }: { errors: unknown[]; body?: Record<string, unknown> }) {
    const save = () => sent({ ...body, ...guard.ack(body) });
    const guard = useOrderOverpayGuard({ id: "o1", customerId: "c1" }, true, () => save());
    const next = React.useRef(0);
    return (
      <div>
        <button onClick={save}>page save</button>
        <button onClick={() => guard.capture(errors[next.current++])}>refuse</button>
        {guard.node}
      </div>
    );
  }
  const press = (name: string | RegExp) => fireEvent.click(screen.getByRole("button", { name }));
  const ask = (errors: unknown[] = [both], body?: Record<string, unknown>) => {
    const view = render(<Page errors={errors} body={body} />);
    press("page save");
    press("refuse");
    return view;
  };
  const radios = () => screen.queryAllByRole("radio") as HTMLInputElement[];
  const choose = (name: RegExp) => fireEvent.click(screen.getByRole("radio", { name }));
  const SAVE = "Save with this choice";
  const lastSent = () => sent.mock.calls.at(-1)![0];

  beforeEach(() => sent.mockReset());

  it("asks with both figures and both choices, none chosen, and focus on the question", () => {
    ask();
    const group = screen.getByRole("radiogroup", {
      name: "The customer paid $100.00. The new total is $80.00.",
    });
    expect(group).toHaveFocus();
    expect(radios().map((r) => [r.closest("label")!.textContent, r.checked])).toEqual([
      ["Leave $20.00 as credit", false],
      ["The payment was typed wrong. Change it to $80.00", false],
    ]);
    expect(new Set(radios().map((r) => r.name)).size).toBe(1);
    expect(screen.getByRole("button", { name: "Record a return" })).toBeInTheDocument();
    expect(screen.queryByText(/overpaid on the invoice/)).toBeNull();
  });

  it("with nothing chosen it can't be sent", () => {
    ask();
    expect(screen.getByRole("button", { name: SAVE })).toBeDisabled();
    press(SAVE);
    expect(sent).toHaveBeenCalledTimes(1);
  });

  it.each<[RegExp, object]>([
    [/as credit/, { answer: "CREDIT", credit: 20 }],
    [/typed wrong/, { answer: "PAYMENT", paymentId: "pay-1", from: 100, to: 80 }],
  ])("%s: the same save goes again with exactly that answer", (name, paidCut) => {
    ask();
    choose(name);
    press(SAVE);
    expect(lastSent()).toStrictEqual({ ...BODY, paidCut });
    press("page save"); // still on screen, so it goes again
    expect(lastSent()).toStrictEqual({ ...BODY, paidCut });
    press("Dismiss");
    press("page save");
    expect(lastSent()).toStrictEqual(BODY);
  });

  it("the page's own Save sends the choice on screen, and none when nothing is picked", () => {
    ask();
    press("page save");
    expect(lastSent()).toStrictEqual(BODY);
    choose(/typed wrong/);
    press("page save");
    const paidCut = { answer: "PAYMENT", paymentId: "pay-1", from: 100, to: 80 };
    expect(lastSent()).toStrictEqual({ ...BODY, paidCut });
  });

  it("only credit possible: the server's reason, and no second choice", () => {
    ask([creditOnly]);
    expect(radios()).toHaveLength(1);
    expect(screen.getByRole("radiogroup")).toHaveAccessibleDescription(
      "This payment was made online.",
    );
    choose(/as credit/);
    press(SAVE);
    expect(lastSent().paidCut).toStrictEqual({ answer: "CREDIT", credit: 20 });
  });

  it("applied credit that goes back whatever is chosen is said before the choices", () => {
    const whyNot = "This payment was made online.";
    ask([refused({ credit: 30, creditReturned: 50, whyNot })]);
    expect(screen.getByRole("radiogroup")).toHaveAccessibleDescription(
      `$50.00 of applied credit goes back to the customer either way. ${whyNot}`,
    );
  });

  it("a refusal without choices: the plain message, and no question", () => {
    render(<Harness error={{ response: { status: 409, data: figures } }} />);
    fireEvent.click(screen.getByText("go"));
    expect(screen.getByRole("alert")).toHaveTextContent("$20.00 overpaid on the invoice");
    expect(screen.queryByRole("radiogroup")).toBeNull();
    expect(screen.queryByRole("button", { name: SAVE })).toBeNull();
  });

  it("new figures: asks again with them, the old answer cleared, focus back on the question", () => {
    const newer = refused(
      { credit: 10, correctPayment: { ...correctPayment, from: 90 } },
      { paid: 90, excess: 10 },
    );
    ask([both, newer]);
    choose(/typed wrong/);
    press(SAVE);
    (document.activeElement as HTMLElement).blur();
    press("refuse");
    expect(screen.getByRole("radiogroup")).toHaveAccessibleName(
      "The customer paid $90.00. The new total is $80.00.",
    );
    expect(screen.getByRole("radiogroup")).toHaveFocus();
    expect(radios().map((r) => r.checked)).toEqual([false, false]);
    expect(screen.getByRole("button", { name: SAVE })).toBeDisabled();
  });

  it.each<[string, RegExp, object]>([
    ["credit", /as credit/, { answer: "CREDIT", credit: 10 }],
    ["payment", /typed wrong/, { answer: "PAYMENT", paymentId: "pay-1", from: 90, to: 80 }],
  ])("the %s sent no longer fits: says why it asks again, then sends today's", (_n, name, now) => {
    const newer = refused(
      { credit: 10, correctPayment: { ...correctPayment, from: 90 }, changed: true },
      { paid: 90, excess: 10 },
    );
    ask([both, newer]);
    expect(screen.queryByText(PAYMENTS_CHANGED)).toBeNull();
    choose(name);
    press(SAVE);
    press("refuse");
    expect(screen.getByText(PAYMENTS_CHANGED)).toBeVisible();
    expect(screen.getByRole("radiogroup")).toHaveAccessibleDescription(PAYMENTS_CHANGED);
    choose(name);
    press(SAVE);
    expect(lastSent().paidCut).toStrictEqual(now);
  });

  it("the edit changed since the question: the choice goes along, and the server checks its figures", () => {
    const { rerender } = ask();
    choose(/as credit/);
    const changed = { ...BODY, items: [{ id: "li-1", unitPrice: 1 }] };
    rerender(<Page errors={[both]} body={changed} />);
    press(SAVE);
    expect(lastSent()).toStrictEqual({ ...changed, paidCut: { answer: "CREDIT", credit: 20 } });
  });

  it("a restriction the refused save had acknowledged goes with the answer", () => {
    const acks = { restrictionOverrides: [{ ruleId: "r1" }], warningHash: "h1" };
    ask([refused({ credit: 20, correctPayment }, {}, { ...BODY, ...acks, notes: "x" })]);
    choose(/as credit/);
    press(SAVE);
    expect(lastSent()).toStrictEqual({
      ...{ ...BODY, ...acks },
      paidCut: { answer: "CREDIT", credit: 20 },
    });
  });

  it("Dismiss clears the question and its answer", () => {
    ask([both, both]);
    choose(/as credit/);
    press("Dismiss");
    expect(screen.queryByRole("radiogroup")).toBeNull();
    press("refuse");
    expect(radios().map((r) => r.checked)).toEqual([false, false]);
  });

  it.each(EXCESS_HOLD_VALUES)("held money (%s) says its own sentence", (heldBy) => {
    render(
      <Harness
        error={{ response: { status: 409, data: { ...figures, heldBy, message: "RAW" } } }}
      />,
    );
    fireEvent.click(screen.getByText("go"));
    const notice = screen.getByRole("alert");
    expect(notice.querySelector("p")!.textContent).toBe(EXCESS_HOLD_SENTENCES[heldBy]);
    expect(screen.queryByRole("radiogroup")).toBeNull();
  });

  it("a hold nobody wrote words for keeps the words it had", () => {
    render(<Harness error={{ response: { status: 409, data: { ...figures, heldBy: "NEW" } } }} />);
    fireEvent.click(screen.getByText("go"));
    expect(screen.getByRole("alert")).toHaveTextContent("$20.00 overpaid on the invoice");
  });
});
