import * as React from "react";
import { act } from "react";
import { fireEvent, renderWithProviders, screen } from "@/test-utils/render";
import {
  OrderInlineReturnsSection,
  type OrderInlineReturnsSectionHandle,
} from "./OrderInlineReturnsSection";
import { netOfReturn } from "./useCounterInlineReturn";
import { RETURN_SAVE_BLOCKED, useOrderInlineReturnSave } from "./use-order-inline-return-save";
import type { InlineReturnQuoteResponse } from "@routeflow/types";
import type { OrderItemsSave } from "@/lib/api/orders";

/**
 * R-1 (SA-1069 section A), the host side: the real Returns section behind Create Order, the order-edit page and the till.
 * A return rides a save only on a CURRENT quote; the till's credit is the current quote or nothing. The quote API is mocked
 * at the hook boundary; time is faked so the 350 ms debounce is exact.
 */
const DEBOUNCE = 350;

jest.mock("@/lib/api/orders", () => ({ useOrder: () => ({ data: undefined }) }));
jest.mock("@/lib/api/products", () => ({
  useProducts: () => ({
    data: { data: [{ id: "prod-1", name: "Widget", unit: "each", unitsPerBox: null }] },
  }),
}));
jest.mock("@/lib/api/tobacco", () => ({
  ...jest.requireActual("@/lib/api/tobacco"),
  useHasAddon: () => true,
}));
const quoteMutate = jest.fn();
jest.mock("@/lib/api/inline-returns", () => ({
  useInlineReturnQuote: () => ({ mutate: quoteMutate, isPending: false }),
}));
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useOptionalAuth: () => ({ user: { role: "OPERATOR" } }),
}));

function quoteWorth(total: number): InlineReturnQuoteResponse {
  return {
    chunks: [
      {
        sourceOrderId: "order-1",
        sourceInvoiceItemId: "inv-1",
        sourceOrderItemId: "oi-1",
        productId: "prod-1",
        pieces: 1,
        subtotal: total,
        taxAmount: 0,
        categoryTax: 0,
        priceSource: "SOURCE_INVOICE",
        unitPrice: total,
      },
    ],
    subtotal: total,
    taxAmount: 0,
    categoryTax: 0,
    total,
    productBreakdown: {},
    canRefund: false,
    paidInFull: false,
    paidMethods: [],
    paidWithStoreCredit: false,
    customerIsWalkIn: false,
  };
}

let handle: React.RefObject<OrderInlineReturnsSectionHandle | null>;
const credits: number[] = [];

function Host({ edit }: { edit?: OrderItemsSave }) {
  handle = React.useRef<OrderInlineReturnsSectionHandle>(null);
  return (
    <OrderInlineReturnsSection
      ref={handle}
      customerId="cust-1"
      edit={edit}
      reasonContext="counter"
      onQuoteTotalChange={(n) => credits.push(n)}
    />
  );
}

beforeEach(() => {
  jest.useFakeTimers();
  jest.clearAllMocks();
  credits.length = 0;
});
afterEach(() => jest.useRealTimers());

function wait(ms: number) {
  act(() => {
    jest.advanceTimersByTime(ms);
  });
}
function answer(total: number) {
  const call = quoteMutate.mock.calls[quoteMutate.mock.calls.length - 1];
  act(() => call[1].onSuccess(quoteWorth(total)));
}
async function openAndAddWidget() {
  const view = renderWithProviders(<Host />);
  fireEvent.click(screen.getByRole("button", { name: "Returns" }));
  fireEvent.change(screen.getByLabelText(/add another product/i), { target: { value: "wid" } });
  fireEvent.click(await screen.findByRole("button", { name: "Widget" }));
  return view;
}
const setQty = (value: string) =>
  fireEvent.change(screen.getByLabelText(/^pieces$/i), { target: { value } });
const lastCredit = () => credits[credits.length - 1];

describe("R-1 M4: the host reads a current quote or nothing", () => {
  it("R-1: quote, change the quantity: the draft is no longer quoted and the till credit drops to nothing at once", async () => {
    await openAndAddWidget();
    setQty("3");
    wait(DEBOUNCE);
    answer(4);
    expect(handle.current?.getDraft()?.quoted).toBe(true);
    expect(lastCredit()).toBe(4);

    setQty("4");
    expect(handle.current?.getDraft()?.quoted).toBe(false);
    expect(lastCredit()).toBe(0);
    expect(netOfReturn(10, lastCredit())).toEqual({ payTotal: 10, storeCredit: 0, returned: 0 }); // not the old $4 off

    wait(DEBOUNCE);
    answer(8);
    expect(handle.current?.getDraft()?.quoted).toBe(true);
    expect(lastCredit()).toBe(8);
    expect(netOfReturn(10, lastCredit())).toEqual({ payTotal: 2, storeCredit: 0, returned: 8 });
  });

  it("W-3747: a price typed on the order asks for the credit again, of the order's own save", async () => {
    const view = await openAndAddWidget();
    setQty("2");
    wait(DEBOUNCE);
    answer(100);
    expect(quoteMutate.mock.calls[0][0]).not.toHaveProperty("edit");

    const edit = { id: "o1", items: [{ id: "oi-1", unitPrice: 45 }] };
    view.rerender(<Host edit={edit} />);
    expect(handle.current?.getDraft()?.quoted).toBe(false); // the 100.00 is not what the save gives now
    wait(DEBOUNCE);
    expect(quoteMutate.mock.calls[1][0]).toMatchObject({ edit });
    answer(90);
    expect(lastCredit()).toBe(90);
    view.rerender(<Host edit={{ ...edit }} />);
    wait(DEBOUNCE);
    expect(quoteMutate).toHaveBeenCalledTimes(2); // the same change again: nothing new to ask
  });

  it("SA-1060 A-5: the draft also returns the box's own quote, and null while it is not current", async () => {
    await openAndAddWidget();
    setQty("3");
    expect(handle.current?.getDraft()?.quote).toBeNull();
    wait(DEBOUNCE);
    answer(4);
    expect(handle.current?.getDraft()?.quote).toEqual(quoteWorth(4));
    setQty("4"); // the lines changed: the old quote is gone at once
    expect(handle.current?.getDraft()?.quote).toBeNull();
  });

  it("R-8: while the quote is pending the draft is not quoted, so a save is blocked, not sent", async () => {
    await openAndAddWidget();
    setQty("3");
    expect(handle.current?.getDraft()?.quoted).toBe(false);
    wait(DEBOUNCE); // asked, not answered
    expect(handle.current?.getDraft()?.quoted).toBe(false);
  });

  it("the blocked-save message says the credit is being worked out", () => {
    expect(RETURN_SAVE_BLOCKED["needs-quote"]).toBe(
      "Working out the return credit. Try again in a moment.",
    );
  });
});

describe("R-5 M7: a draft nobody chose a reason for saves under EXCESS_ORDER", () => {
  it("the draft carries the default reason with no interaction", async () => {
    await openAndAddWidget();
    expect(handle.current?.getDraft()?.captureReason).toBe("EXCESS_ORDER");
  });

  it("the counter's section reads 'Bought too many'", async () => {
    await openAndAddWidget();
    expect(screen.getByLabelText(/reason for all items/i)).toHaveDisplayValue("Bought too many");
  });
});

describe("M12: the collapsed section still contributes no draft", () => {
  it("collapsing with lines asks to discard; a collapsed section has no draft", async () => {
    await openAndAddWidget();
    expect(handle.current?.getDraft()).not.toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Returns" }));
    expect(screen.getByRole("alert")).toHaveTextContent("Discard this return?");
  });
});

describe("M14: a half-typed credit price blocks the save with its own sentence", () => {
  it("the draft is not quoted and carries the problem, and nothing was asked", async () => {
    await openAndAddWidget();
    setQty("2");
    fireEvent.click(screen.getByRole("button", { name: /options for widget/i }));
    fireEvent.change(screen.getByLabelText(/^credit price$/i), { target: { value: "1.00" } });
    wait(DEBOUNCE * 2);
    expect(quoteMutate).not.toHaveBeenCalled();
    const draft = handle.current?.getDraft();
    expect(draft?.quoted).toBe(false);
    expect(draft?.problem).toMatch(/^Widget: /);
  });
});

describe("review-c MUST 3: a blocked save says why the credit is missing, and it is true", () => {
  let save: ReturnType<typeof useOrderInlineReturnSave>;
  const blocked: string[] = [];
  function SaveHost() {
    const ref = React.useRef<OrderInlineReturnsSectionHandle>(null);
    save = useOrderInlineReturnSave(ref, (_why, message) => blocked.push(message));
    return <OrderInlineReturnsSection ref={ref} customerId="cust-1" reasonContext="counter" />;
  }
  async function askFor(qty: string) {
    renderWithProviders(<SaveHost />);
    fireEvent.click(screen.getByRole("button", { name: "Returns" }));
    fireEvent.change(screen.getByLabelText(/add another product/i), { target: { value: "wid" } });
    fireEvent.click(await screen.findByRole("button", { name: "Widget" }));
    setQty(qty);
    wait(DEBOUNCE);
  }
  const fail = (error: unknown) => {
    const call = quoteMutate.mock.calls[quoteMutate.mock.calls.length - 1];
    act(() => call[1].onError(error));
  };
  beforeEach(() => {
    blocked.length = 0;
  });

  it("pending: the fixed 'working out' sentence", async () => {
    await askFor("3");
    expect(save.prepare("cust-1", "order-1")).toBeNull();
    expect(blocked).toEqual([RETURN_SAVE_BLOCKED["needs-quote"]]);
  });

  it("a refused quote (400): the server's own sentence, not 'working out'", async () => {
    await askFor("99");
    fail({ response: { status: 400, data: { message: "That is more than was sold" } } });
    expect(save.prepare("cust-1", "order-1")).toBeNull();
    expect(blocked).toEqual(["That is more than was sold"]);
  });

  it("a quote that failed (500): the section's own 'could not get' sentence", async () => {
    await askFor("3");
    fail({ response: { status: 500, data: {} } });
    expect(save.prepare("cust-1", "order-1")).toBeNull();
    expect(blocked).toHaveLength(1);
    expect(blocked[0]).not.toMatch(/working out/i);
    expect(blocked[0]).toMatch(/quote/i);
  });
});

describe("NS-13 (SA-1060 A-4): the quote names the order being edited, and only then", () => {
  async function addWidget(props: Partial<React.ComponentProps<typeof OrderInlineReturnsSection>>) {
    renderWithProviders(<OrderInlineReturnsSection customerId="cust-1" {...props} />);
    fireEvent.click(screen.getByRole("button", { name: "Returns" }));
    fireEvent.change(screen.getByLabelText(/add another product/i), { target: { value: "wid" } });
    fireEvent.click(await screen.findByRole("button", { name: "Widget" }));
    setQty("3");
    wait(DEBOUNCE);
    return quoteMutate.mock.calls[quoteMutate.mock.calls.length - 1][0];
  }

  it("edit mode (the host passes the order being edited) sends it as editingOrderId", async () => {
    const request = await addWidget({ entryOrderId: "order-edit" });
    expect(request).toMatchObject({ customerId: "cust-1", editingOrderId: "order-edit" });
  });

  it("New order (no entry order) sends no editingOrderId at all", async () => {
    const request = await addWidget({});
    expect(request).not.toHaveProperty("editingOrderId");
    expect(request.items).toHaveLength(1);
  });
});
