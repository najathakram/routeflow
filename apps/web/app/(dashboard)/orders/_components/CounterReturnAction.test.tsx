import * as React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { CounterReturnAction } from "./CounterReturnAction";

/**
 * POS-4: the counter-sale receipt's "Return items" entry point. It reuses the order-detail
 * "Record return" gates (orders_inline_returns add-on + orderActionAccess staff roles) and opens the
 * existing RecordInlineReturnDialog for the sale's own order. No void exists, so none is offered.
 */
let addon = true;
let role: string | undefined = "OPERATOR";
let orderState: { data?: { id: string; customerId: string; customer?: { businessName: string } } } =
  {};
jest.mock("@/lib/api/tobacco", () => ({ useHasAddon: () => addon }));
jest.mock("@/lib/api/orders", () => ({ useOrder: () => orderState }));
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useOptionalAuth: () => ({ user: role ? { role } : null }),
}));

const dialogProps = jest.fn();
let recorded: ((r?: unknown, info?: unknown) => void) | undefined;
jest.mock("@/app/(dashboard)/returns/_components/RecordInlineReturnDialog", () => ({
  RecordInlineReturnDialog: (p: Record<string, unknown>) => {
    dialogProps(p);
    recorded = p.onRecorded as typeof recorded;
    return p.open ? <div data-testid="dialog-open" /> : null;
  },
}));

beforeEach(() => {
  jest.clearAllMocks();
  addon = true;
  role = "OPERATOR";
  orderState = { data: { id: "o1", customerId: "c1", customer: { businessName: "Walk-in" } } };
});

describe("CounterReturnAction", () => {
  it("is hidden without the add-on", () => {
    addon = false;
    const { container } = render(<CounterReturnAction orderId="o1" />);
    expect(container).toBeEmptyDOMElement();
  });
  it.each(["CUSTOMER", "DRIVER", undefined])("is hidden for role %s", (r) => {
    role = r;
    const { container } = render(<CounterReturnAction orderId="o1" />);
    expect(container).toBeEmptyDOMElement();
  });
  it("is hidden while the order is not loaded", () => {
    orderState = {};
    const { container } = render(<CounterReturnAction orderId="o1" />);
    expect(container).toBeEmptyDOMElement();
  });
  it("is visible when add-on, staff role and order all hold, with no Void anywhere", () => {
    const { container } = render(<CounterReturnAction orderId="o1" />);
    expect(screen.getByRole("button", { name: "Return items" })).toBeInTheDocument();
    expect(container.textContent).not.toMatch(/void/i);
  });
  it("opens the existing dialog for that sale's order", () => {
    render(<CounterReturnAction orderId="o1" />);
    expect(screen.queryByTestId("dialog-open")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Return items" }));
    expect(screen.getByTestId("dialog-open")).toBeInTheDocument();
    expect(dialogProps).toHaveBeenLastCalledWith(
      expect.objectContaining({ open: true, orderId: "o1", customerId: "c1" }),
    );
  });
  it("SA-740: pins the return to THIS sale (sourceOrderId = the sale's order) so a walk-in never matches another receipt", () => {
    render(<CounterReturnAction orderId="o1" />);
    expect(dialogProps).toHaveBeenLastCalledWith(
      expect.objectContaining({ orderId: "o1", sourceOrderId: "o1" }),
    );
  });
  it("passes allowRefund to the dialog and styles the button full-width on a phone", () => {
    render(<CounterReturnAction orderId="o1" />);
    expect(dialogProps).toHaveBeenLastCalledWith(expect.objectContaining({ allowRefund: true }));
    expect(screen.getByRole("button", { name: "Return items" }).className).toMatch(
      /w-full sm:w-auto/,
    );
  });
  it("SHOULD 3: the recorded line spans both columns of the receipt's 2-column grid and keeps its flex behaviour", () => {
    render(<CounterReturnAction orderId="o1" />);
    fireEvent.click(screen.getByRole("button", { name: "Return items" }));
    React.act(() => recorded?.({}, { resolution: "STORE_CREDIT", amount: 12.4 }));
    const cls = screen.getByRole("status").className;
    expect(cls).toMatch(/(^|\s)col-span-2(\s|$)/);
    expect(cls).toMatch(/(^|\s)basis-full(\s|$)/);
    expect(cls).toMatch(/(^|\s)order-last(\s|$)/);
  });
  it("calls onRecorded once a return is recorded (not on a bare close)", () => {
    const onRecorded = jest.fn();
    render(<CounterReturnAction orderId="o1" onRecorded={onRecorded} />);
    fireEvent.click(screen.getByRole("button", { name: "Return items" }));
    expect(onRecorded).not.toHaveBeenCalled();
    React.act(() => recorded?.({}, { resolution: "STORE_CREDIT", amount: 12.4 }));
    expect(onRecorded).toHaveBeenCalledTimes(1);
  });
  it("store credit: names the amount and the customer, and never says to hand money back", () => {
    orderState = { data: { id: "o1", customerId: "c1", customer: { businessName: "Acme Deli" } } };
    const { container } = render(<CounterReturnAction orderId="o1" />);
    fireEvent.click(screen.getByRole("button", { name: "Return items" }));
    React.act(() => recorded?.({}, { resolution: "STORE_CREDIT", amount: 12.4 }));
    expect(screen.getByRole("status")).toHaveTextContent(
      "Return recorded. $12.40 given as store credit for Acme Deli.",
    );
    expect(screen.getByRole("status").textContent).not.toMatch(
      /hand|cash|back to the customer|card/i,
    );
    expect(container.textContent).not.toMatch(/void/i);
  });
  it("store credit with no amount or name still never says to hand money back", () => {
    orderState = { data: { id: "o1", customerId: "c1" } };
    render(<CounterReturnAction orderId="o1" />);
    fireEvent.click(screen.getByRole("button", { name: "Return items" }));
    React.act(() => recorded?.({}, undefined));
    expect(screen.getByRole("status")).toHaveTextContent(
      "Return recorded. Credit given for the customer.",
    );
    expect(screen.getByRole("status").textContent).not.toMatch(/hand|cash|back to the customer/i);
  });
  it("cash refund: repeats the hand-back line", () => {
    render(<CounterReturnAction orderId="o1" />);
    fireEvent.click(screen.getByRole("button", { name: "Return items" }));
    React.act(() => recorded?.({}, { resolution: "REFUND", tender: "CASH", amount: 12.4 }));
    expect(screen.getByRole("status")).toHaveTextContent(
      "Return recorded. Refunded $12.40 in cash. Hand it back to the customer.",
    );
  });
  it("W21b: a whole-sale return keeps its success line when the row flips to fully returned", () => {
    const { rerender } = render(<CounterReturnAction orderId="o1" canReturn />);
    fireEvent.click(screen.getByRole("button", { name: "Return items" }));
    React.act(() => recorded?.({}, { resolution: "REFUND", tender: "CASH", amount: 12.4 }));
    // the refetch marks the sale FULL: the component must stay mounted with its success line
    rerender(<CounterReturnAction orderId="o1" canReturn={false} />);
    expect(screen.getByRole("status")).toHaveTextContent(
      "Return recorded. Refunded $12.40 in cash. Hand it back to the customer.",
    );
    expect(screen.getByRole("button", { name: "Return items" })).toBeInTheDocument();
  });
  it("W21b: once the dialog closes on a fully returned sale, the button goes but the success line stays", () => {
    const { rerender } = render(<CounterReturnAction orderId="o1" canReturn />);
    fireEvent.click(screen.getByRole("button", { name: "Return items" }));
    React.act(() => recorded?.({}, { resolution: "REFUND", tender: "CASH", amount: 12.4 }));
    rerender(<CounterReturnAction orderId="o1" canReturn={false} />);
    const onClose = dialogProps.mock.calls.at(-1)?.[0].onClose as () => void;
    React.act(() => onClose());
    expect(screen.queryByRole("button", { name: "Return items" })).toBeNull();
    expect(screen.getByRole("status")).toHaveTextContent(
      "Return recorded. Refunded $12.40 in cash. Hand it back to the customer.",
    );
  });
  it("W21b: a sale that is already fully returned offers no Return items button", () => {
    render(<CounterReturnAction orderId="o1" canReturn={false} />);
    expect(screen.queryByRole("button", { name: "Return items" })).toBeNull();
  });
  it("card refund: repeats the card line", () => {
    render(<CounterReturnAction orderId="o1" />);
    fireEvent.click(screen.getByRole("button", { name: "Return items" }));
    React.act(() => recorded?.({}, { resolution: "REFUND", tender: "CARD", amount: 12.4 }));
    expect(screen.getByRole("status")).toHaveTextContent(
      "Return recorded. Refunded $12.40 to the card. Give it back on the customer's card at the terminal.",
    );
  });
  it("a saved return with the refund still pending says so and never says to hand money over", () => {
    orderState = { data: { id: "o1", customerId: "c1", customer: { businessName: "Acme Deli" } } };
    render(<CounterReturnAction orderId="o1" />);
    fireEvent.click(screen.getByRole("button", { name: "Return items" }));
    React.act(() =>
      recorded?.({}, { resolution: "REFUND", tender: "CASH", amount: 12.4, pending: true }),
    );
    expect(screen.getByRole("status")).toHaveTextContent(
      "Return — refund pending, nothing paid out",
    );
    expect(screen.getByRole("status").textContent).not.toMatch(/\$/);
    expect(screen.getByRole("status").textContent).not.toMatch(/^Return recorded/);
  });
  it("a voided sale's saved return says there is nothing to give back, never that a refund is pending (R-4291)", () => {
    orderState = { data: { id: "o1", customerId: "c1", customer: { businessName: "Acme Deli" } } };
    render(<CounterReturnAction orderId="o1" />);
    fireEvent.click(screen.getByRole("button", { name: "Return items" }));
    React.act(() =>
      recorded?.({}, { resolution: "REFUND", amount: 12.4, pending: true, saleVoided: true }),
    );
    expect(screen.getByRole("status")).toHaveTextContent("Return recorded, nothing to give back");
    expect(screen.getByRole("status").textContent).not.toMatch(/pending|\$/);
  });
  it("SA-929: the toast words the server's recorded figures (check, $9.50), whatever was chosen on screen", () => {
    render(<CounterReturnAction orderId="o1" />);
    fireEvent.click(screen.getByRole("button", { name: "Return items" }));
    React.act(() => recorded?.({}, { resolution: "REFUND", tender: "CHECK", amount: 9.5 }));
    expect(screen.getByRole("status")).toHaveTextContent(
      "Return recorded. Refunded $9.50 by check. Hand it back to the customer.",
    );
  });
  it("SA-929: a refund the server recorded with no tender says only what it knows", () => {
    render(<CounterReturnAction orderId="o1" />);
    fireEvent.click(screen.getByRole("button", { name: "Return items" }));
    React.act(() => recorded?.({}, { resolution: "REFUND", amount: 9.5 }));
    expect(screen.getByRole("status").textContent).toBe("Return recorded. Refunded $9.50.");
  });
  it("mm-ux retake: the recorded line is scrolled into view (it sat below the fold of the Today's sales sheet)", () => {
    const scroll = jest.fn();
    Element.prototype.scrollIntoView = scroll;
    render(<CounterReturnAction orderId="o1" />);
    fireEvent.click(screen.getByRole("button", { name: "Return items" }));
    React.act(() => recorded?.({}, { resolution: "REFUND", tender: "CASH", amount: 9.5 }));
    expect(scroll).toHaveBeenCalledWith({ block: "nearest" });
  });
  it("mm-ux 390: the line is scrolled into view again once the return dialog has closed (the sheet re-lays out then)", async () => {
    const scroll = jest.fn();
    Element.prototype.scrollIntoView = scroll;
    render(<CounterReturnAction orderId="o1" />);
    fireEvent.click(screen.getByRole("button", { name: "Return items" }));
    React.act(() => recorded?.({}, { resolution: "REFUND", tender: "CASH", amount: 9.5 }));
    scroll.mockClear();
    const onClose = dialogProps.mock.calls.at(-1)?.[0].onClose as () => void;
    React.act(() => onClose());
    await waitFor(() => expect(scroll).toHaveBeenCalledWith({ block: "end" }));
  });
  it("W21b: Done returns focus to the Return items button, not body", () => {
    render(<CounterReturnAction orderId="o1" />);
    const btn = screen.getByRole("button", { name: "Return items" });
    fireEvent.click(btn);
    const evt = new Event("focus", { cancelable: true });
    const onCloseAutoFocus = dialogProps.mock.calls.at(-1)?.[0].onCloseAutoFocus as (
      e: Event,
    ) => void;
    document.body.focus();
    React.act(() => onCloseAutoFocus(evt));
    expect(evt.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(btn);
  });
});

describe("CounterReturnAction in a read-only workspace", () => {
  it("is disabled up front with the shared read-only line and a click does not open the dialog", () => {
    const { ReadOnlyGateProvider } = jest.requireActual("@/lib/read-only-gate");
    render(
      <ReadOnlyGateProvider view={{ status: "READ_ONLY" } as never}>
        <CounterReturnAction orderId="o1" />
      </ReadOnlyGateProvider>,
    );
    const btn = screen.getByRole("button", { name: "Return items" });
    expect(btn).toBeDisabled();
    expect(btn.getAttribute("title")?.length).toBeGreaterThan(0);
    expect(btn).toHaveAttribute("aria-describedby");
    fireEvent.click(btn);
    expect(screen.queryByTestId("dialog-open")).toBeNull();
  });

  it("an ACTIVE workspace is unchanged: enabled, undescribed, and it opens the dialog", () => {
    const { ReadOnlyGateProvider } = jest.requireActual("@/lib/read-only-gate");
    render(
      <ReadOnlyGateProvider view={{ status: "ACTIVE" } as never}>
        <CounterReturnAction orderId="o1" />
      </ReadOnlyGateProvider>,
    );
    const btn = screen.getByRole("button", { name: "Return items" });
    expect(btn).toBeEnabled();
    expect(btn).not.toHaveAttribute("aria-describedby");
    fireEvent.click(btn);
    expect(screen.getByTestId("dialog-open")).toBeInTheDocument();
  });
});
