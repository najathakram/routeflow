import * as React from "react";
import { fireEvent, render, screen } from "@testing-library/react";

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
