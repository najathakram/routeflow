import * as React from "react";
import { act } from "react";
import { fireEvent, renderWithProviders, screen, within } from "@/test-utils/render";
import { InlineReturnSection, type InlineReturnSectionState } from "./InlineReturnSection";
import { NOTHING_BOUGHT_BEFORE_MESSAGE } from "@routeflow/returns";
import type { InlineReturnQuoteChunk, InlineReturnQuoteResponse } from "@routeflow/types";

// R-1 (SA-1069 section A): the section is ONE render. The quote is asked on its own RETURN_QUOTE_DEBOUNCE_MS (350 ms)
// after the last change to the lines; time is faked so that window is exact. The behaviours that are new in the
// one-step UI are covered in InlineReturnSection.one-step.test.tsx; this file keeps the original (#2406) coverage.
const DEBOUNCE = 350;

// Same mocking convention as RecordInlineReturnDialog.test.tsx (this section's own extraction
// source) — mock the hook module directly rather than apiClient.
// The entry order the section prefills its rows from (undefined = no prefill). A `mock`-prefixed
// name so the hoisted factory may read it.
let mockEntryOrder: unknown;
jest.mock("@/lib/api/orders", () => ({
  useOrder: (id: string) => ({ data: id ? mockEntryOrder : undefined }),
}));

const PRODUCT = { id: "prod-1", name: "Widget", unit: "each", unitsPerBox: null };
let productResults: (typeof PRODUCT)[] = [];

jest.mock("@/lib/api/products", () => ({
  useProducts: () => ({ data: { data: productResults } }),
}));

const quoteMutate = jest.fn();

jest.mock("@/lib/api/inline-returns", () => ({
  useInlineReturnQuote: () => ({ mutate: quoteMutate, isPending: false }),
}));

// #2695: the credit price override is role-gated; the real AuthProvider (renderWithProviders) has
// no user, so only useOptionalAuth is swapped for a role this file controls.
let authRole: string | undefined;
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useOptionalAuth: () => (authRole ? { user: { role: authRole } } : null),
}));

function chunk(overrides: Partial<InlineReturnQuoteChunk> = {}): InlineReturnQuoteChunk {
  return {
    sourceOrderId: "order-newest",
    sourceInvoiceItemId: "inv-item-1",
    sourceOrderItemId: "order-item-1",
    productId: "prod-1",
    pieces: 10,
    subtotal: 20,
    taxAmount: 2,
    categoryTax: 0,
    priceSource: "SOURCE_INVOICE",
    unitPrice: 2,
    ...overrides,
  };
}

function quoteResponse(chunks: InlineReturnQuoteChunk[]): InlineReturnQuoteResponse {
  return {
    chunks,
    subtotal: chunks.reduce((s, c) => s + c.subtotal, 0),
    taxAmount: chunks.reduce((s, c) => s + c.taxAmount, 0),
    categoryTax: chunks.reduce((s, c) => s + c.categoryTax, 0),
    total: chunks.reduce((s, c) => s + c.subtotal + c.taxAmount + c.categoryTax, 0),
    productBreakdown: {},
    canRefund: false,
    paidInFull: false,
    paidMethods: [],
    paidWithStoreCredit: false,
    customerIsWalkIn: false,
  };
}

function resolveNextQuote(data: InlineReturnQuoteResponse) {
  const call = quoteMutate.mock.calls[quoteMutate.mock.calls.length - 1];
  act(() => call[1].onSuccess(data));
}
function rejectNextQuote(error: unknown) {
  const call = quoteMutate.mock.calls[quoteMutate.mock.calls.length - 1];
  act(() => call[1].onError(error));
}
function wait(ms: number) {
  act(() => {
    jest.advanceTimersByTime(ms);
  });
}

beforeEach(() => {
  jest.useFakeTimers();
  jest.clearAllMocks();
  productResults = [PRODUCT];
  authRole = undefined;
  mockEntryOrder = undefined;
});
afterEach(() => {
  jest.useRealTimers();
});

function renderSection(
  props: Partial<React.ComponentProps<typeof InlineReturnSection>> = {},
): InlineReturnSectionState[] {
  const states: InlineReturnSectionState[] = [];
  renderWithProviders(
    <InlineReturnSection customerId="cust-1" onStateChange={(s) => states.push(s)} {...props} />,
  );
  return states;
}

const row = (productId = "prod-1") => screen.getByTestId(`return-line-${productId}`);
const optionsToggle = (name = "Widget") =>
  screen.getByRole("button", { name: new RegExp(`options for ${name}`, "i") });

/** Search for a product and pick it from the list: it lands as a line at 1 piece. */
async function pick(name = "Widget", term = name.slice(0, 3).toLowerCase()) {
  fireEvent.change(screen.getByLabelText(/add another product/i), { target: { value: term } });
  fireEvent.click(await screen.findByRole("button", { name }));
}

/** Add Widget, set its pieces and the reason for all items, and let the debounced quote go out. */
async function addProductAndQuote(pieces: string) {
  await pick();
  fireEvent.change(screen.getByLabelText(/^pieces$/i), { target: { value: pieces } });
  fireEvent.change(screen.getByLabelText(/reason for all items/i), {
    target: { value: "DAMAGED" },
  });
  wait(DEBOUNCE);
  expect(quoteMutate).toHaveBeenCalledTimes(1);
}

describe("InlineReturnSection — NS-13 (SA-1060 A-4): editingOrderId rides only when the host names it", () => {
  it("the Returns dialog and the counter (an entry order, a source sale) send no editingOrderId", async () => {
    renderSection({ entryOrderId: "ord-1", sourceOrderId: "ord-1" });
    await addProductAndQuote("2");
    const req = quoteMutate.mock.calls[0][0];
    expect(req).not.toHaveProperty("editingOrderId");
    expect(req.sourceOrderId).toBe("ord-1");
  });

  it("a host that passes editingOrderId (the order edit) sends it", async () => {
    renderSection({ entryOrderId: "ord-1", editingOrderId: "ord-1" });
    await addProductAndQuote("2");
    expect(quoteMutate.mock.calls[0][0]).toMatchObject({ editingOrderId: "ord-1" });
  });
});

describe("InlineReturnSection — lines to quote (#2406)", () => {
  it("shows 'What came back' with no products by default, no Get quote, and asks nothing", () => {
    renderSection();
    expect(screen.getByText(/what came back/i)).toBeInTheDocument();
    expect(screen.getByText(/no products yet/i)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /get quote/i })).toBeNull();
    wait(DEBOUNCE * 3);
    expect(quoteMutate).not.toHaveBeenCalled();
  });

  it("goods credited before (W-3008): the Total is what is left, and the form says why", async () => {
    renderSection();
    await addProductAndQuote("10");
    resolveNextQuote({ ...quoteResponse([chunk()]), alreadyCredited: 5 });
    await screen.findByText(/from an earlier order/i);
    expect(screen.getByTestId("return-summary")).toHaveTextContent(
      "$5.00 was already credited, so it isn't given again.",
    );
  });

  it("adding a product, entering qty + reason, quotes by itself, shows covered chunks and forwards state", async () => {
    const states = renderSection();
    await addProductAndQuote("10");

    const req = quoteMutate.mock.calls[0][0];
    expect(req.items).toEqual([{ productId: "prod-1", qty: 1, boxes: 0, pieces: 10 }]);

    resolveNextQuote(quoteResponse([chunk()]));
    await screen.findByText(/from an earlier order/i);
    expect(screen.getByText("Net $20.00")).toBeInTheDocument();
    expect(screen.queryByText(/already credited/)).toBeNull();
    // subtotal + tax, as the summary's Total and as the line's own credit
    expect(within(screen.getByTestId("return-summary")).getByText("$22.00")).toBeInTheDocument();
    expect(screen.getByTestId("return-line-summary-prod-1")).toHaveTextContent("Credit $22.00");

    const last = states[states.length - 1];
    expect(last.quoteStatus).toBe("current");
    expect(last.captureReason).toBe("DAMAGED");
    expect(last.quote?.chunks).toHaveLength(1);
  });

  it("an excess chunk (not on any invoice) is flagged in words, with the default 'credit at current price' pick", async () => {
    renderSection();
    await addProductAndQuote("16");
    resolveNextQuote(
      quoteResponse([
        chunk({ pieces: 10 }),
        chunk({ sourceOrderId: null, sourceInvoiceItemId: null, pieces: 6, subtotal: 15 }),
      ]),
    );
    expect(await screen.findByTestId("return-line-flag-prod-1")).toHaveTextContent(
      "6 not on any invoice · Credit at current price",
    );
    fireEvent.click(optionsToggle());
    expect(screen.getByRole("radio", { name: /credit at current price/i })).toBeChecked();
  });

  it("W-3157: never-billed pieces and pieces beyond the invoice read as one 'not billed' count", async () => {
    renderSection();
    await addProductAndQuote("40");
    resolveNextQuote(
      quoteResponse([
        chunk({ pieces: 34, neverBilled: true, subtotal: 0 }),
        chunk({ sourceOrderId: null, sourceInvoiceItemId: null, pieces: 6, subtotal: 15 }),
      ]),
    );
    expect(await screen.findByTestId("return-line-flag-prod-1")).toHaveTextContent(
      "40 not billed · 34 no credit · 6 at current price",
    );
  });

  it("getQuoteEnabled=false asks nothing even with qty entered (dialog's own carrying-order gate)", async () => {
    renderSection({ getQuoteEnabled: false, waitingFor: "Choose the order above." });
    await pick();
    fireEvent.change(screen.getByLabelText(/^pieces$/i), { target: { value: "5" } });
    wait(DEBOUNCE * 3);
    expect(quoteMutate).not.toHaveBeenCalled();
    expect(screen.getByText("Choose the order above.")).toBeInTheDocument();
  });
});

describe("InlineReturnSection — quote refusal (#2406)", () => {
  it("shows the API's message inline as an alert and keeps the lines (no onQuoteRefused any more)", async () => {
    const states = renderSection();
    await addProductAndQuote("10");
    rejectNextQuote({ response: { status: 400, data: { message: "Cannot quote this customer" } } });
    expect(await screen.findByRole("alert")).toHaveTextContent("Cannot quote this customer");
    expect(states[states.length - 1].quoteStatus).toBe("refused");
    expect(screen.getByLabelText(/^pieces$/i)).toHaveValue(10);
  });

  it("shows any other server refusal's message inline too", async () => {
    renderSection();
    await addProductAndQuote("10");
    rejectNextQuote({ response: { status: 409, data: { message: "Server error" } } });
    await screen.findByText("Server error");
  });
});

describe("InlineReturnSection — resetToken (#2406)", () => {
  it("bumping resetToken clears the operator's typed lines", async () => {
    const { rerender } = renderWithProviders(
      <InlineReturnSection customerId="cust-1" resetToken={0} />,
    );
    await pick();
    expect(screen.getByText("Widget")).toBeInTheDocument();

    rerender(<InlineReturnSection customerId="cust-1" resetToken={1} />);
    expect(screen.queryByText("Widget", { selector: "p" })).not.toBeInTheDocument();
    expect(screen.getByText(/no products yet/i)).toBeInTheDocument();
  });
});

describe("InlineReturnSection — hidden (#2406)", () => {
  it("renders nothing while hidden", () => {
    renderWithProviders(<InlineReturnSection customerId="cust-1" hidden />);
    expect(screen.queryByText(/what came back/i)).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/reason for all items/i)).not.toBeInTheDocument();
  });
});

describe("InlineReturnSection — 'return only what was bought' with nothing bought (#2693)", () => {
  it("an all-excess quote disables the option, says so in plain words, and never sends an empty re-quote", async () => {
    renderSection();
    await addProductAndQuote("6");
    resolveNextQuote(
      quoteResponse([
        chunk({ sourceOrderId: null, sourceInvoiceItemId: null, pieces: 6, subtotal: 15 }),
      ]),
    );
    expect(await screen.findByTestId("return-line-flag-prod-1")).toHaveTextContent(
      "not on any invoice",
    );
    fireEvent.click(optionsToggle());
    const onlyBought = screen.getByRole("radio", { name: /return only what was bought/i });
    expect(onlyBought).toBeDisabled();
    expect(screen.getByText(/hasn't bought these items before/i)).toBeInTheDocument();
    expect(screen.getByText(NOTHING_BOUGHT_BEFORE_MESSAGE)).toBeInTheDocument();

    fireEvent.click(onlyBought);
    wait(DEBOUNCE * 2);
    expect(quoteMutate).toHaveBeenCalledTimes(1); // only the original quote, never a re-quote
    expect(screen.getByRole("radio", { name: /credit at current price/i })).toBeChecked();
    expect(screen.queryByText(/must contain at least 1 elements/i)).not.toBeInTheDocument();
  });
});

// B891 (symptom pin): every line's "Pieces" label used to share the label-derived id
// "qty-(pieces)", so line 2's label targeted LINE 1's input and line 2's input was unlabelled.
describe("InlineReturnSection — each line's labels target that line's own fields (B891)", () => {
  it("two lines ⇒ two distinct, correctly-labelled Qty inputs", async () => {
    productResults = [PRODUCT, { id: "prod-2", name: "Gadget", unit: "each", unitsPerBox: null }];
    renderSection();
    await pick();
    await pick("Gadget");

    const qty = screen.getAllByLabelText(/^pieces$/i) as HTMLInputElement[];
    expect(qty).toHaveLength(2);
    expect(qty[0]).not.toBe(qty[1]);
    expect(qty[0].id).not.toBe(qty[1].id);
    // Typing through line 2's label reaches line 2's input only.
    fireEvent.change(qty[1], { target: { value: "7" } });
    expect(qty[1].value).toBe("7");
    expect(qty[0].value).not.toBe("7");
  });
});

describe("InlineReturnSection — #2695 staff credit price override", () => {
  async function addProduct(pieces: string) {
    await pick();
    fireEvent.change(screen.getByLabelText(/^pieces$/i), { target: { value: pieces } });
    // W-711: the credit price sits behind the line's options
    fireEvent.click(optionsToggle());
  }

  it.each([["DRIVER"], ["CUSTOMER"], [undefined]])(
    "is never offered to %s (the server would 400 it)",
    async (role) => {
      authRole = role;
      renderSection();
      await addProduct("4");
      expect(screen.queryByLabelText(/credit price/i)).not.toBeInTheDocument();
      expect(screen.queryByLabelText(/why the lower price/i)).not.toBeInTheDocument();
    },
  );

  it.each([["OPERATOR"], ["TENANT_ADMIN"]])(
    "%s: a price + reason goes on the quote request, trimmed",
    async (role) => {
      authRole = role;
      const states = renderSection();
      await addProduct("4");
      fireEvent.change(screen.getByLabelText(/credit price/i), { target: { value: "3.50" } });
      fireEvent.change(screen.getByLabelText(/why the lower price/i), {
        target: { value: "  damaged box " },
      });
      wait(DEBOUNCE);
      expect(quoteMutate).toHaveBeenCalledTimes(1);
      expect(quoteMutate.mock.calls[0][0].items).toEqual([
        {
          productId: "prod-1",
          qty: 1,
          boxes: 0,
          pieces: 4,
          creditUnitPrice: 3.5,
          overrideReason: "damaged box",
        },
      ]);
      // The host's capture reads these same lines (buildCaptureRequest), so it sends the same override.
      expect(states[states.length - 1].lines[0]).toMatchObject({ creditUnitPrice: "3.50" });
    },
  );

  it("a price without a reason sends NO request and says why (a problem message, not a server alert)", async () => {
    authRole = "OPERATOR";
    renderSection();
    await addProduct("4");
    fireEvent.change(screen.getByLabelText(/credit price/i), { target: { value: "3.50" } });
    wait(DEBOUNCE * 2);
    expect(quoteMutate).not.toHaveBeenCalled();
    expect(screen.getByText(/widget: say why the credit price is lower/i)).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("the quote shows a lowered line as the server priced it: the new price, the default it replaced, and why", async () => {
    authRole = "OPERATOR";
    renderSection();
    await addProduct("4");
    fireEvent.change(screen.getByLabelText(/credit price/i), { target: { value: "3.50" } });
    fireEvent.change(screen.getByLabelText(/why the lower price/i), {
      target: { value: "dented" },
    });
    wait(DEBOUNCE);
    expect(quoteMutate).toHaveBeenCalledTimes(1);
    resolveNextQuote(
      quoteResponse([
        chunk({
          pieces: 4,
          subtotal: 14,
          taxAmount: 0.7,
          priceSource: "MANUAL",
          unitPrice: 3.5,
          originalPrice: 5,
          overrideReason: "dented",
        }),
      ]),
    );
    expect(
      await screen.findByText("Credit lowered to $3.50 each from $5.00 each — dented"),
    ).toBeInTheDocument();
  });

  it("'Return only what was bought' re-quotes WITH the override", async () => {
    authRole = "OPERATOR";
    renderSection();
    await addProduct("6");
    fireEvent.change(screen.getByLabelText(/credit price/i), { target: { value: "3.50" } });
    fireEvent.change(screen.getByLabelText(/why the lower price/i), {
      target: { value: "dented" },
    });
    wait(DEBOUNCE);
    expect(quoteMutate).toHaveBeenCalledTimes(1);
    resolveNextQuote(
      quoteResponse([chunk({ pieces: 4 }), chunk({ sourceOrderId: null, pieces: 2 })]),
    );
    fireEvent.click(await screen.findByLabelText(/return only what was bought/i));
    wait(DEBOUNCE);
    expect(quoteMutate).toHaveBeenCalledTimes(2);
    expect(quoteMutate.mock.calls[1][0].items).toEqual([
      {
        productId: "prod-1",
        qty: 1,
        boxes: 0,
        pieces: 4,
        creditUnitPrice: 3.5,
        overrideReason: "dented",
      },
    ]);
  });

  it("a RETURN_CREDIT_OVER_CAP 400 renders the server's message inline, marks the line, keeps the typed override to fix, and a new price asks again", async () => {
    authRole = "OPERATOR";
    const states = renderSection();
    await addProduct("4");
    fireEvent.change(screen.getByLabelText(/credit price/i), { target: { value: "9.99" } });
    fireEvent.change(screen.getByLabelText(/why the lower price/i), { target: { value: "x" } });
    wait(DEBOUNCE);
    expect(quoteMutate).toHaveBeenCalledTimes(1);
    const message =
      "Widget: a credit price can only be lowered — the most this return can credit is $5.00 per unit.";
    rejectNextQuote({
      response: {
        status: 400,
        data: { code: "RETURN_CREDIT_OVER_CAP", productId: "prod-1", message },
      },
    });
    expect(await screen.findByRole("alert")).toHaveTextContent(message);
    expect(states[states.length - 1].quoteStatus).toBe("refused");
    expect(screen.getByLabelText(/^pieces$/i)).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByLabelText(/credit price/i)).toHaveValue("9.99");
    // fixing the price starts a new quote on its own
    fireEvent.change(screen.getByLabelText(/credit price/i), { target: { value: "4" } });
    expect(states[states.length - 1].quoteStatus).toBe("pending");
    expect(screen.queryByRole("alert")).toBeNull();
    wait(DEBOUNCE);
    expect(quoteMutate).toHaveBeenCalledTimes(2);
  });

  describe("two prefilled rows of ONE product (a Case line and a pack line on the source order)", () => {
    const twoRows = () => {
      mockEntryOrder = {
        id: "ord-1",
        lineItems: [
          { id: "li-1", productId: "prod-1", name: "Widget (case)", qty: 2, status: "OPEN" },
          { id: "li-2", productId: "prod-1", name: "Widget (pack)", qty: 6, status: "OPEN" },
        ],
      };
      renderSection({ entryOrderId: "ord-1" });
    };
    const qtyInputs = () => screen.getAllByLabelText(/^pieces$/i);
    const openAllOptions = () =>
      screen
        .getAllByRole("button", { name: /^options for /i })
        .forEach((b) => b.getAttribute("aria-expanded") === "false" && fireEvent.click(b));
    const priceInputs = () => (openAllOptions(), screen.getAllByLabelText(/credit price/i));
    const reasonInputs = () => (openAllOptions(), screen.getAllByLabelText(/why the lower price/i));

    it("BR-5: a price typed on row 1 shows on row 2 too and quotes ONE merged item, with no refusal", async () => {
      authRole = "OPERATOR";
      twoRows();
      expect(await screen.findAllByLabelText(/^pieces$/i)).toHaveLength(2);
      fireEvent.change(qtyInputs()[0], { target: { value: "1" } });
      fireEvent.change(qtyInputs()[1], { target: { value: "2" } });
      fireEvent.change(priceInputs()[0], { target: { value: "3" } });
      fireEvent.change(reasonInputs()[0], { target: { value: "dented" } });
      // SA-1079: the price belongs to the product, so row 2 holds it as well: nothing to disagree about
      expect(priceInputs()[1]).toHaveValue("3");
      expect(reasonInputs()[1]).toHaveValue("dented");
      expect(
        screen.queryByText(/two rows of this product have different credit prices/i),
      ).not.toBeInTheDocument();
      wait(DEBOUNCE * 2);
      expect(quoteMutate).toHaveBeenCalledTimes(1);
      expect(quoteMutate.mock.calls[0][0].items).toEqual([
        {
          productId: "prod-1",
          qty: 1,
          boxes: 0,
          pieces: 3,
          creditUnitPrice: 3,
          overrideReason: "dented",
        },
      ]);
    });

    it("the same override on both rows quotes ONE merged item carrying it", async () => {
      authRole = "OPERATOR";
      twoRows();
      expect(await screen.findAllByLabelText(/^pieces$/i)).toHaveLength(2);
      fireEvent.change(qtyInputs()[0], { target: { value: "1" } });
      fireEvent.change(qtyInputs()[1], { target: { value: "2" } });
      for (const i of [0, 1]) {
        fireEvent.change(priceInputs()[i], { target: { value: "3" } });
        fireEvent.change(reasonInputs()[i], { target: { value: "dented" } });
      }
      expect(
        screen.queryByText(/two rows of this product have different credit prices/i),
      ).not.toBeInTheDocument();
      fireEvent.change(screen.getByLabelText(/reason for all items/i), {
        target: { value: "DAMAGED" },
      });
      wait(DEBOUNCE);
      expect(quoteMutate).toHaveBeenCalledTimes(1);
      expect(quoteMutate.mock.calls[0][0].items).toEqual([
        {
          productId: "prod-1",
          qty: 1,
          boxes: 0,
          pieces: 3,
          creditUnitPrice: 3,
          overrideReason: "dented",
        },
      ]);
    });

    it("an UNTOUCHED duplicate row (no quantity) is skipped, not a blocker: the quote sends the touched row only", async () => {
      authRole = "OPERATOR";
      twoRows();
      expect(await screen.findAllByLabelText(/^pieces$/i)).toHaveLength(2);
      fireEvent.change(qtyInputs()[0], { target: { value: "2" } });
      fireEvent.change(priceInputs()[0], { target: { value: "3" } });
      fireEvent.change(reasonInputs()[0], { target: { value: "dented" } });
      expect(
        screen.queryByText(/two rows of this product have different credit prices/i),
      ).not.toBeInTheDocument();
      wait(DEBOUNCE);
      expect(quoteMutate).toHaveBeenCalledTimes(1);
      expect(quoteMutate.mock.calls[0][0].items).toEqual([
        {
          productId: "prod-1",
          qty: 1,
          boxes: 0,
          pieces: 2,
          creditUnitPrice: 3,
          overrideReason: "dented",
        },
      ]);
    });
  });
});

describe("InlineReturnSection — Remove offers Undo, counter reason labels (R7b 3.1)", () => {
  const COUNTER_ORDER = {
    id: "order-c",
    orderNumber: "ORD-1",
    customerId: "cust-1",
    counterSale: true,
    lineItems: [
      {
        id: "li-1",
        productId: "prod-1",
        product: { id: "prod-1", name: "Cola 12oz Can", unit: "each", unitsPerBox: null },
        qty: 4,
        unitPrice: 2,
        status: "CONFIRMED",
      },
      {
        id: "li-2",
        productId: "prod-2",
        product: { id: "prod-2", name: "Ice Bag 10lb", unit: "each", unitsPerBox: null },
        qty: 2,
        unitPrice: 3,
        status: "CONFIRMED",
      },
    ],
  };

  it("Remove offers Undo that restores the line with its quantity", async () => {
    mockEntryOrder = COUNTER_ORDER;
    renderSection({ entryOrderId: "order-c" });
    await screen.findByText("Cola 12oz Can");
    const qty = screen.getAllByLabelText(/^pieces$/i)[0] as HTMLInputElement;
    fireEvent.change(qty, { target: { value: "1" } });
    fireEvent.click(screen.getAllByRole("button", { name: /^remove$/i })[0]);
    expect(screen.queryByLabelText(/^pieces$/i, { selector: "[value='1']" })).toBeNull();
    expect(screen.getByText(/removed cola 12oz can/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /^undo$/i }));
    expect(screen.queryByText(/removed cola 12oz can/i)).toBeNull();
    const back = screen.getAllByLabelText(/^pieces$/i) as HTMLInputElement[];
    expect(back).toHaveLength(2);
    expect(back[0].value).toBe("1"); // back in its place, with the quantity typed
    expect(screen.getAllByText(/cola 12oz can|ice bag 10lb/i)[0]).toHaveTextContent(
      "Cola 12oz Can",
    );
  });

  it("adding a product that sits in the Undo slot discards the slot and adds it once", async () => {
    mockEntryOrder = COUNTER_ORDER;
    productResults = [{ id: "prod-1", name: "Cola 12oz Can", unit: "each", unitsPerBox: null }];
    renderSection({ entryOrderId: "order-c" });
    await screen.findByText("Cola 12oz Can");
    fireEvent.click(screen.getAllByRole("button", { name: /^remove$/i })[0]);
    expect(screen.getByRole("button", { name: /^undo$/i })).toBeInTheDocument();
    await pick("Cola 12oz Can", "col");
    expect(screen.queryByRole("button", { name: /^undo$/i })).toBeNull();
    expect(screen.getAllByText("Cola 12oz Can")).toHaveLength(1);
  });

  it("a counter-sale return shows counter reason labels", async () => {
    mockEntryOrder = COUNTER_ORDER;
    renderSection({ entryOrderId: "order-c" });
    await screen.findByText("Cola 12oz Can");
    const reason = screen.getByLabelText(/reason for all items/i) as HTMLSelectElement;
    const labels = Array.from(reason.options).map((o) => o.text);
    expect(labels).toEqual(
      expect.arrayContaining([
        "Damaged",
        "Wrong item",
        "Changed their mind",
        "Faulty",
        "Bought too many",
      ]),
    );
    expect(labels).not.toContain("Customer Refused");
    // the value sent is still the enum value
    expect(Array.from(reason.options).find((o) => o.text === "Changed their mind")?.value).toBe(
      "CUSTOMER_REFUSED",
    );
  });

  it("a delivery return keeps the delivery labels", async () => {
    mockEntryOrder = { ...COUNTER_ORDER, counterSale: false };
    renderSection({ entryOrderId: "order-c" });
    await screen.findByText("Cola 12oz Can");
    const reason = screen.getByLabelText(/reason for all items/i) as HTMLSelectElement;
    expect(Array.from(reason.options).map((o) => o.text)).toContain("Customer Refused");
  });
});
