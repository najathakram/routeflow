import * as React from "react";
import { act } from "react";
import { readFileSync } from "fs";
import { join } from "path";
import { fireEvent, renderWithProviders, screen, within } from "@/test-utils/render";
import { InlineReturnSection } from "../../returns/_components/InlineReturnSection";
import { DEFAULT_RETURN_REASON } from "@routeflow/returns";
import { CreditMemoForm } from "./CreditMemoForm";
import { markReadOnlyToasted } from "@/lib/read-only-refusal";
import type { CreditMemoQuote, CreditMemoQuoteChunk } from "@/lib/api/credit-memos";

/**
 * B1660 PR-3b: the "New credit memo" form. The API (PR-3a's POST /credit-memos/quote and POST /credit-memos) is mocked at the
 * hook boundary; time is faked so the 350 ms quote debounce is exact. Numbers in the quote are the server's: the form shows them.
 */
const DEBOUNCE = 350;

const mockQuoteMutate = jest.fn();
const mockCreateMutate = jest.fn();
const mockInlineQuoteMutate = jest.fn();
const mockCnMutate = jest.fn();
jest.mock("@/lib/api/credit-memos", () => ({
  ...jest.requireActual("@/lib/api/credit-memos"),
  useCreditMemoQuote: () => ({ mutate: mockQuoteMutate, isPending: false }),
  useCreateCreditMemo: () => ({ mutate: mockCreateMutate, isPending: false }),
}));
jest.mock("@/lib/api/inline-returns", () => ({
  useInlineReturnQuote: () => ({ mutate: mockInlineQuoteMutate, isPending: false }),
}));

let mockSavedMemo: unknown;
jest.mock("@/lib/api/credit-notes", () => ({
  ...jest.requireActual("@/lib/api/credit-notes"),
  useCreateCreditNote: () => ({ mutate: mockCnMutate, isPending: false }),
  useCreditNote: (id: string) => ({ data: id ? mockSavedMemo : undefined }),
}));
jest.mock("@/lib/api/orders", () => ({ useOrder: () => ({ data: undefined }) }));
let mockCustomerList: { id: string; businessName: string; contactName?: string }[] = [];
const mockUseCustomers = jest.fn((_params?: object, _options?: { enabled?: boolean }) => ({
  data: { data: mockCustomerList },
}));
jest.mock("@/lib/api/customers", () => ({
  useCustomers: (params?: object, options?: { enabled?: boolean }) =>
    mockUseCustomers(params, options),
  useCustomer: () => ({ data: undefined }),
}));
let mockInvoiceList: {
  id: string;
  invoiceNumber: string;
  orderId?: string;
  status: string;
  issueDate?: string;
}[] = [];
let mockInvoiceDetail: unknown;
// R-1616: the tenant's "Automatically apply credits" switch; every test but the PR-3d block runs with it OFF.
let mockAutoApplyOn = false;
jest.mock("@/lib/api/invoices", () => ({
  useInvoices: () => ({ data: { data: mockInvoiceList } }),
  useInvoiceSettings: () => ({ data: { creditAutoApplyOnSend: mockAutoApplyOn } }),
  // the detail is served only for the id it was seeded with, so a test pins WHICH invoice a caller loads
  useInvoice: (id: string) => ({
    data:
      id && id === (mockInvoiceDetail as { id?: string } | undefined)?.id
        ? mockInvoiceDetail
        : undefined,
  }),
}));
const WIDGET = { id: "prod-1", name: "Widget", unit: "each", unitsPerBox: null };
const GADGET = { id: "prod-2", name: "Gadget", unit: "each", unitsPerBox: null };
jest.mock("@/lib/api/products", () => ({
  useProducts: () => ({ data: { data: [WIDGET, GADGET] } }),
}));
const mockHasAddon = jest.fn((_key: string) => false); // m4: every add-on is OFF; the memo form must not depend on one
jest.mock("@/lib/api/tobacco", () => ({
  ...jest.requireActual("@/lib/api/tobacco"),
  useHasAddon: (key: string) => mockHasAddon(key),
}));
let mockDenied: string[];
jest.mock("@/lib/api/my-permissions", () => ({ useDeniedGroups: () => mockDenied }));
let mockRole: string | undefined;
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useOptionalAuth: () => (mockRole ? { user: { role: mockRole } } : null),
}));

const ACME = { id: "cust-1", businessName: "Acme" };

function chunk(over: Partial<CreditMemoQuoteChunk> = {}): CreditMemoQuoteChunk {
  return {
    sourceOrderId: "order-1",
    sourceInvoiceItemId: "inv-item-1",
    sourceOrderItemId: "order-item-1",
    productId: "prod-1",
    pieces: 5,
    subtotal: 100,
    taxAmount: 25.08,
    categoryTax: 0,
    priceSource: "SOURCE_INVOICE",
    unitPrice: 2,
    neverSold: false,
    sourceInvoiceNumber: "INV-104",
    leftToCredit: 5,
    restockDefault: true,
    ...over,
  };
}

function memoQuote(over: Partial<CreditMemoQuote> = {}, c: Partial<CreditMemoQuoteChunk> = {}) {
  return {
    chunks: [chunk(c)],
    subtotal: 100,
    taxAmount: 25.08,
    categoryTax: 0,
    total: 125.08,
    productBreakdown: {},
    canRefund: false,
    paidInFull: false,
    paidMethods: [],
    paidWithStoreCredit: false,
    customerIsWalkIn: false,
    carryingOrderId: "order-carry",
    noProductsReason: null,
    ...over,
  } as CreditMemoQuote;
}

/** What the next quote answers; a test replaces it. */
let nextQuote: (dto: { reason?: string; sourceOrderId?: string }) => CreditMemoQuote;

beforeEach(() => {
  jest.useFakeTimers();
  jest.clearAllMocks();
  mockDenied = [];
  mockRole = undefined;
  mockSavedMemo = undefined;
  mockCustomerList = [];
  mockInvoiceList = [];
  mockInvoiceDetail = undefined;
  mockAutoApplyOn = false;
  nextQuote = () => memoQuote();
  mockQuoteMutate.mockImplementation((dto, opts) => opts?.onSuccess?.(nextQuote(dto)));
});
afterEach(() => {
  jest.useRealTimers();
});

function renderForm(props: Partial<React.ComponentProps<typeof CreditMemoForm>> = {}) {
  const onSuccess = jest.fn();
  const onClose = jest.fn();
  renderWithProviders(
    <CreditMemoForm open onClose={onClose} onSuccess={onSuccess} customer={ACME} {...props} />,
  );
  return { onSuccess, onClose };
}
function wait(ms: number) {
  act(() => {
    jest.advanceTimersByTime(ms);
  });
}
/** R-1594: the memo form starts with no reason, so a test that is not about the reason picks the old default after adding. */
async function addProduct(
  name = "Widget",
  term = name.slice(0, 3).toLowerCase(),
  reason: string | null = DEFAULT_RETURN_REASON,
) {
  fireEvent.change(screen.getByLabelText(/add another product/i), { target: { value: term } });
  fireEvent.click(await screen.findByRole("button", { name }));
  wait(DEBOUNCE);
  const why = screen.queryByLabelText("Why?"); // a no-products quote moves to "Just an amount": no reason there
  if (reason && why) fireEvent.change(why, { target: { value: reason } });
}
const qtyInputs = () => screen.getAllByLabelText(/^pieces$/i) as HTMLInputElement[];
function setQty(value: string, index = 0) {
  fireEvent.change(qtyInputs()[index], { target: { value } });
}
const giveButton = () => screen.getByRole("button", { name: /^give .*credit$|^give credit$/i });
const shelfTicks = () => screen.queryAllByLabelText(/back on the shelf/i) as HTMLInputElement[];
const mode = (name: string, pressed?: boolean) =>
  screen.getByRole("button", { name, ...(pressed === undefined ? {} : { pressed }) });

describe("test 1: opens on Products, customer prefilled", () => {
  it("is titled 'New credit memo', on Products, with Acme as a chip and no customer search", () => {
    renderForm();
    expect(screen.getByText("New credit memo")).toBeTruthy();
    expect(mode("Products", true)).toBeTruthy();
    expect(screen.getByText("Acme")).toBeTruthy();
    expect(screen.queryByPlaceholderText(/search by business name/i)).toBeNull();
  });

  it("without a prefilled customer it asks for one with the search box", () => {
    renderForm({ customer: undefined });
    expect(screen.getByPlaceholderText(/search by business name/i)).toBeTruthy();
  });
});

describe("R-1578 MINOR 2: a tall products memo scrolls inside the modal, not off the screen", () => {
  it("the products area scrolls at 65vh, and neither the customer search nor the footer is inside it", async () => {
    renderForm();
    await addProduct("Widget");
    await addProduct("Gadget");
    const area = screen.getByRole("button", { name: "Products" }).closest(".overflow-y-auto");
    expect(area).toBeTruthy();
    expect(area?.className).toContain("max-h-[65vh]");
    expect(area?.contains(screen.getByLabelText(/add another product/i))).toBe(true);
    expect(area?.contains(giveButton())).toBe(false);
  });

  it("the customer search stays above the scroll area, so its list is not clipped", () => {
    renderForm({ customer: undefined });
    const search = screen.getByPlaceholderText(/search by business name/i);
    expect(search.closest(".overflow-y-auto")).toBeNull();
  });
});

describe("SA lens ruling: the customer picker keeps the contact name, as the old modal did", () => {
  const pickBy = (term: string) => {
    fireEvent.change(screen.getByPlaceholderText(/search by business name/i), {
      target: { value: term },
    });
    wait(300);
  };

  it("a list row and then the chip show the contact when there is one", () => {
    mockCustomerList = [{ id: "cust-1", businessName: "Acme", contactName: "Jo Park" }];
    renderForm({ customer: undefined });
    pickBy("Acm");
    expect(screen.getByText("Jo Park")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Acme/ }));
    wait(DEBOUNCE);
    expect(screen.getByText("Jo Park").className).toContain("text-navy/70");
  });

  it("shows no empty span when there is no contact", () => {
    mockCustomerList = [{ id: "cust-1", businessName: "Acme" }];
    renderForm({ customer: undefined });
    pickBy("Acm");
    const row = screen.getByRole("button", { name: "Acme" });
    expect(row.querySelectorAll("span.text-xs")).toHaveLength(0);
    fireEvent.click(row);
    expect(document.querySelectorAll('span[class~="text-xs"]')).toHaveLength(0);
  });
});

describe("R-1525 M-1: the product results are in flow inside the scroll area, not an absolute list it would clip", () => {
  it("the memo form's results sit in the scroll area and are not absolutely positioned", async () => {
    renderForm();
    fireEvent.change(screen.getByLabelText(/add another product/i), { target: { value: "wid" } });
    const row = await screen.findByRole("button", { name: "Widget" });
    const list = row.parentElement as HTMLElement;
    expect(list.className).not.toContain("absolute");
    expect(list.closest(".overflow-y-auto")).toBeTruthy();
  });

  it("every other host keeps the dropdown list (the shared default is unchanged)", async () => {
    renderWithProviders(<InlineReturnSection customerId="cust-1" />);
    fireEvent.change(screen.getByLabelText(/add another product/i), { target: { value: "wid" } });
    const row = await screen.findByRole("button", { name: "Widget" });
    expect((row.parentElement as HTMLElement).className).toContain("absolute");
  });
});

describe("R-1578 NIT 4: switching customer after a no-sales customer starts on Products again", () => {
  it("quotes the new customer without a click on Products", () => {
    mockCustomerList = [
      { id: "cust-1", businessName: "Acme" },
      { id: "cust-2", businessName: "Birch" },
    ];
    nextQuote = () =>
      memoQuote({ carryingOrderId: null, noProductsReason: "NO_SALES", chunks: [] });
    const pick = (name: string) => {
      fireEvent.change(screen.getByPlaceholderText(/search by business name/i), {
        target: { value: name.slice(0, 3) },
      });
      wait(300);
      fireEvent.click(screen.getByRole("button", { name }));
    };
    renderForm({ customer: undefined });
    pick("Acme");
    wait(DEBOUNCE);
    expect(mode("Just an amount", true)).toBeTruthy();
    nextQuote = () => memoQuote({ chunks: [] });
    fireEvent.click(screen.getByTitle("Change customer"));
    pick("Birch");
    wait(DEBOUNCE);
    expect(mode("Products", true)).toBeTruthy();
    expect(mockQuoteMutate.mock.calls.at(-1)?.[0].customerId).toBe("cust-2");
  });
});

describe("m3: the customer list is only fetched while the form is open", () => {
  it("a closed form asks for nothing; an open one asks", () => {
    renderForm({ open: false });
    expect(mockUseCustomers).toHaveBeenCalled();
    expect(mockUseCustomers.mock.calls.every(([, o]) => o?.enabled === false)).toBe(true);
  });
  it("an open form enables the list", () => {
    renderForm();
    expect(mockUseCustomers.mock.calls.some(([, o]) => o?.enabled === true)).toBe(true);
  });
});

describe("test 2: the button shows the quote's total", () => {
  it("reads 'Give $125.08 credit' from the quote, re-quotes on a change, and waits while pending", async () => {
    renderForm();
    await addProduct();
    expect(giveButton().textContent).toBe("Give $125.08 credit");
    expect((giveButton() as HTMLButtonElement).disabled).toBe(false);
    expect(mockQuoteMutate).toHaveBeenCalledTimes(1);

    setQty("7"); // the lines changed: no quote for them yet
    expect(
      (screen.getByRole("button", { name: /^give credit$/i }) as HTMLButtonElement).disabled,
    ).toBe(true);
    wait(DEBOUNCE);
    expect(mockQuoteMutate).toHaveBeenCalledTimes(2);
    expect(giveButton().textContent).toBe("Give $125.08 credit");
  });

  it("has no money arithmetic in CreditMemoForm.tsx", () => {
    const source = readFileSync(join(__dirname, "CreditMemoForm.tsx"), "utf8")
      .replace(/import \* as/g, "import as")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/\/\/.*$/gm, "")
      .replace(/"(?:[^"\\\n]|\\.)*"/g, '""')
      .replace(/`(?:[^`\\]|\\.)*`/g, "``");
    expect(source).not.toMatch(/\*/);
    expect(source).not.toMatch(/toFixed|parseFloat|Math\.|\.reduce\(/);
    expect(source).not.toMatch(/\b(quote|chunk|c|cn|memo)\??\.\w+\s*[-+]\s*\w/);
  });
});

describe("test 3: save posts the memo routes only", () => {
  it("posts POST /credit-memos once with orderId = carryingOrderId and STORE_CREDIT; no order is asked", async () => {
    renderForm();
    await addProduct();
    expect(screen.queryByText(/carrying order|which order/i)).toBeNull();
    fireEvent.click(giveButton());
    fireEvent.click(giveButton());
    expect(mockCreateMutate).toHaveBeenCalledTimes(1);
    expect(mockCreateMutate.mock.calls[0][0]).toMatchObject({
      customerId: "cust-1",
      orderId: "order-carry",
      resolution: "STORE_CREDIT",
      items: [{ productId: "prod-1", pieces: 1 }],
    });
    expect(mockCreateMutate.mock.calls[0][0].returnKey).toBeTruthy();
    expect(mockQuoteMutate).toHaveBeenCalled();
    expect(mockInlineQuoteMutate).not.toHaveBeenCalled();
  });
});

describe("test 4: Back on the shelf", () => {
  it("follows the reason until the clerk touches it, is kept after that, and shows on every line", async () => {
    renderForm();
    await addProduct("Widget");
    await addProduct("Gadget");
    expect(shelfTicks()).toHaveLength(2);
    expect(shelfTicks().every((t) => t.checked)).toBe(true);

    fireEvent.change(screen.getByLabelText("Why?"), { target: { value: "DAMAGED" } });
    expect(shelfTicks().every((t) => !t.checked)).toBe(true);

    fireEvent.click(shelfTicks()[0]); // the clerk's own tick
    fireEvent.change(screen.getByLabelText("Why?"), { target: { value: "QUALITY_ISSUE" } });
    expect(shelfTicks()[0].checked).toBe(true);
    expect(shelfTicks()[1].checked).toBe(false);
  });

  it("sends each line's tick and says so on the done line", async () => {
    mockSavedMemo = { id: "cn-1", amount: 125.08, amountUsed: 0 };
    renderForm();
    await addProduct();
    fireEvent.click(giveButton());
    expect(mockCreateMutate.mock.calls[0][0].items[0].restock).toBe(true);
    act(() =>
      mockCreateMutate.mock.calls[0][1].onSuccess({
        id: "ret-1",
        orderId: "order-carry",
        customerId: "cust-1",
        creditNoteId: "cn-1",
      }),
    );
    expect(screen.getByText(/back in stock/i)).toBeTruthy();
  });

  it("says 'Not added to stock.' when no line is ticked", async () => {
    mockSavedMemo = { id: "cn-1", amount: 125.08, amountUsed: 0 };
    renderForm();
    await addProduct();
    fireEvent.click(shelfTicks()[0]);
    fireEvent.click(giveButton());
    act(() =>
      mockCreateMutate.mock.calls[0][1].onSuccess({
        id: "ret-1",
        orderId: "order-carry",
        customerId: "cust-1",
        creditNoteId: "cn-1",
      }),
    );
    expect(screen.getByText("Not added to stock.")).toBeTruthy();
  });
});

describe("W-3157: pieces that were never billed", () => {
  const free = { neverBilled: true, unitPrice: 0, subtotal: 0, taxAmount: 0, leftToCredit: null };
  const freeChunk = chunk({ ...free, pieces: 34, sourceInvoiceItemId: null } as never);

  it("a price under the selling price is not a raise, though a never-billed piece reads 0.00", async () => {
    nextQuote = () => memoQuote({ chunks: [freeChunk, chunk({ pieces: 6, unitPrice: 2 })] });
    mockRole = "OPERATOR";
    renderForm();
    await addProduct();
    fireEvent.click(screen.getByRole("button", { name: /options for widget/i }));
    fireEvent.change(screen.getByLabelText(/credit price/i), { target: { value: "1.50" } });
    fireEvent.change(screen.getByLabelText(/why the lower price/i), {
      target: { value: "Damaged" },
    });
    wait(DEBOUNCE);
    expect(screen.queryByText(/not raise it/i)).toBeNull();
    expect(giveButton()).toBeEnabled();
  });

  it("all unbilled: says so before saving, and never claims a memo after", async () => {
    nextQuote = () => memoQuote({ chunks: [freeChunk], subtotal: 0, taxAmount: 0, total: 0 });
    renderForm();
    await addProduct();
    expect(
      screen.getByText(
        "These 34 pieces were never billed, so there's nothing to credit. To give money anyway, use Just an amount.",
      ),
    ).toBeTruthy();
    expect(screen.getByText("No credit memo is made.")).toBeTruthy();
    expect(screen.queryByText(/is given as store credit/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Record the return, no credit" }));
    act(() =>
      mockCreateMutate.mock.calls[0][1].onSuccess({
        id: "ret-1",
        orderId: "order-carry",
        customerId: "cust-1",
        creditNoteId: null,
      }),
    );
    expect(screen.getByText("Return saved. No credit memo.")).toBeTruthy();
    expect(screen.queryByText("Credit memo saved.")).toBeNull();
  });
});

describe("test 5: a product the customer never bought", () => {
  it("says so as soon as the line is quoted, and the save goes through a confirm", async () => {
    nextQuote = () =>
      memoQuote({}, { neverSold: true, leftToCredit: null, restockDefault: false, taxAmount: 0 });
    renderForm();
    await addProduct();
    expect(
      screen.getByText("Acme hasn't bought this from you. No tax, not added to stock."),
    ).toBeTruthy();
    fireEvent.click(giveButton());
    expect(mockCreateMutate).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: /yes, give credit/i }));
    expect(mockCreateMutate).toHaveBeenCalledTimes(1);
  });
});

describe("R-1525 L2: a never-sold line cannot be put back on the shelf", () => {
  async function neverSoldLine() {
    nextQuote = () =>
      memoQuote({}, { neverSold: true, leftToCredit: null, restockDefault: false, taxAmount: 0 });
    renderForm();
    await addProduct();
  }
  const shelfBox = () => screen.getByLabelText(/back on the shelf/i) as HTMLInputElement;

  it("shows the tick off and disabled", async () => {
    await neverSoldLine();
    expect(shelfBox().checked).toBe(false);
    expect(shelfBox().disabled).toBe(true);
  });

  it("sends restock false and the done line says it was not added to stock", async () => {
    await neverSoldLine();
    fireEvent.click(giveButton());
    fireEvent.click(screen.getByRole("button", { name: /yes, give credit/i }));
    expect(mockCreateMutate.mock.calls[0][0].items[0].restock).toBe(false);
    act(() =>
      mockCreateMutate.mock.calls[0][1].onSuccess({
        id: "ret-1",
        orderId: "order-carry",
        customerId: "cust-1",
        creditNoteId: "cn-1",
      }),
    );
    expect(screen.getByText("Not added to stock.")).toBeTruthy();
    expect(screen.queryByText("Back in stock.")).toBeNull();
  });

  it("a sold line's tick is still the clerk's to change", async () => {
    renderForm();
    await addProduct();
    expect(shelfBox().disabled).toBe(false);
  });
});

describe("a 403 from the memo routes (ORDERS and FINANCE both required)", () => {
  it("shows the server's access sentence, not the returns add-on line", async () => {
    renderForm();
    await addProduct();
    mockCreateMutate.mockImplementationOnce((_body, opts) =>
      opts.onError({
        response: {
          status: 403,
          data: {
            code: "PERMISSION_DENIED",
            message: "You do not have access to this feature. Ask your account admin.",
          },
        },
      }),
    );
    fireEvent.click(giveButton());
    expect(screen.getByRole("alert").textContent).toBe(
      "You do not have access to this feature. Ask your account admin.",
    );
  });
});

describe("W-1942b: a read-only refusal the app already toasted is not said again", () => {
  it("shows no line in the form", async () => {
    const err = { response: { status: 403, data: { code: "READ_ONLY", message: "server words" } } };
    markReadOnlyToasted(err);
    mockCreateMutate.mockImplementationOnce((_body, opts) => opts.onError(err));
    renderForm();
    await addProduct();
    fireEvent.click(giveButton());
    expect(mockCreateMutate).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

describe("a plan-gate 403 from the memo routes (SA ruling, memo plan-gate copy)", () => {
  const PLAN = "Credit memos aren't included in your current plan.";
  const gate = (code: string) => ({
    response: {
      status: 403,
      data: { code, flag: "flag.credit_notes", message: "server text, never shown" },
    },
  });

  it("a saved memo refused by the plan gate says credit memos are not in the plan", async () => {
    renderForm();
    await addProduct();
    mockCreateMutate.mockImplementationOnce((_body, opts) => opts.onError(gate("PLAN_GATE")));
    fireEvent.click(giveButton());
    expect(screen.getByRole("alert").textContent).toBe(PLAN);
    expect(screen.queryByText(/Returns are not enabled/)).toBeNull();
  });

  it("a quote refused by the plan gate says the same", async () => {
    renderForm();
    mockQuoteMutate.mockImplementation((_dto, opts) => opts?.onError?.(gate("PLAN_GATE")));
    await addProduct();
    expect(screen.getByText(PLAN)).toBeTruthy();
    expect(screen.queryByText(/Returns are not enabled/)).toBeNull();
  });

  it("PLAN_GATE_UNAVAILABLE (the gate service is down) is not worded as a plan refusal", async () => {
    renderForm();
    await addProduct();
    mockCreateMutate.mockImplementationOnce((_body, opts) =>
      opts.onError(gate("PLAN_GATE_UNAVAILABLE")),
    );
    fireEvent.click(giveButton());
    expect(screen.queryByText(PLAN)).toBeNull();
    expect(screen.queryByText("server text, never shown")).toBeNull();
    expect(screen.getByRole("alert").textContent).toBe("Couldn't check your plan. Try again.");
    expect(screen.queryByText(/Returns are not enabled/)).toBeNull();
  });
});

describe("test 6: already credited in full", () => {
  it("is flagged and needs a typed reason before it can be saved", async () => {
    nextQuote = () => memoQuote({}, { leftToCredit: 0 });
    renderForm();
    await addProduct();
    expect(screen.getByText("Credited before")).toBeTruthy();
    expect((giveButton() as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText(/why credit widget again/i), {
      target: { value: "Customer rang to say the second box was bad too" },
    });
    expect((giveButton() as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(giveButton());
    expect(mockCreateMutate.mock.calls[0][0].items[0].alreadyReturnedReason).toBe(
      "Customer rang to say the second box was bad too",
    );
  });
});

describe("the server's already-credited refusal (B961) when the quote did not flag it", () => {
  const SENTENCE =
    "Some of these goods were already returned or credited for this customer. Enter a reason to credit them again.";
  const refusal = (productId?: string) => ({
    response: {
      status: 400,
      data: {
        code: "INLINE_RETURN_ALREADY_RETURNED_REASON_REQUIRED",
        message: SENTENCE,
        productId,
      },
    },
  });

  it("shows the sentence in the form, opens the reason field, and a retry carries the reason on a fresh key", async () => {
    renderForm();
    await addProduct();
    mockCreateMutate.mockImplementationOnce((_body, opts) => opts.onError(refusal("prod-1")));
    fireEvent.click(giveButton());
    const firstKey = mockCreateMutate.mock.calls[0][0].returnKey;
    expect(screen.getByRole("alert").textContent).toBe(SENTENCE);
    expect(screen.getByText("Credited before")).toBeTruthy();
    expect((giveButton() as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText(/why credit widget again/i), {
      target: { value: "Rang to say the replacement box was bad too" },
    });
    expect((giveButton() as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(giveButton());
    const retry = mockCreateMutate.mock.calls[1][0];
    expect(retry.items[0].alreadyReturnedReason).toBe(
      "Rang to say the replacement box was bad too",
    );
    expect(retry.returnKey).not.toBe(firstKey);
  });

  it("with no product named, every product asks for its reason", async () => {
    renderForm();
    await addProduct();
    mockCreateMutate.mockImplementationOnce((_body, opts) => opts.onError(refusal()));
    fireEvent.click(giveButton());
    expect(screen.getByLabelText(/why credit widget again/i)).toBeTruthy();
  });
});

describe("TEST A: leftToCredit null is not 'already credited'", () => {
  it("only the chunk at 0 asks for a reason; the null chunk saves with none", async () => {
    nextQuote = () => {
      const q = memoQuote({}, { leftToCredit: 0 });
      q.chunks.push(chunk({ productId: "prod-2", leftToCredit: null }));
      return q;
    };
    renderForm();
    await addProduct("Widget");
    await addProduct("Gadget");
    expect(screen.getAllByText("Credited before")).toHaveLength(1);
    expect(screen.queryByLabelText(/why credit gadget again/i)).toBeNull();
    fireEvent.change(screen.getByLabelText(/why credit widget again/i), {
      target: { value: "Rang to say it was bad" },
    });
    expect((giveButton() as HTMLButtonElement).disabled).toBe(false);
  });

  it("a null chunk alone is never blocked", async () => {
    nextQuote = () => memoQuote({}, { leftToCredit: null });
    renderForm();
    await addProduct();
    expect(screen.queryByText("Credited before")).toBeNull();
    expect((giveButton() as HTMLButtonElement).disabled).toBe(false);
  });
});

describe("test 7: nothing to credit by product", () => {
  it("NO_SALES lands on 'Just an amount' and says why", async () => {
    nextQuote = () => memoQuote({ carryingOrderId: null, noProductsReason: "NO_SALES" });
    renderForm();
    await addProduct();
    expect(mode("Just an amount", true)).toBeTruthy();
    expect(
      screen.getByText("Acme has no sales yet, so there are no products to credit."),
    ).toBeTruthy();
  });

  it("M2 (deviation 4): the form quotes on open with no products, so NO_SALES lands on 'Just an amount' at once", () => {
    nextQuote = () =>
      memoQuote({ carryingOrderId: null, noProductsReason: "NO_SALES", chunks: [] });
    renderForm();
    wait(DEBOUNCE);
    expect(mockQuoteMutate).toHaveBeenCalledTimes(1);
    expect(mockQuoteMutate.mock.calls[0][0].items).toEqual([]);
    expect(mode("Just an amount", true)).toBeTruthy();
    expect(
      screen.getByText("Acme has no sales yet, so there are no products to credit."),
    ).toBeTruthy();
  });

  it("M2: ORDERLESS_INVOICES lands on 'Just an amount' straight away too", () => {
    nextQuote = () =>
      memoQuote({ carryingOrderId: null, noProductsReason: "ORDERLESS_INVOICES", chunks: [] });
    renderForm();
    wait(DEBOUNCE);
    expect(mode("Just an amount", true)).toBeTruthy();
  });

  it("M2: with products to credit the empty quote stays on Products: no summary, nothing to give yet", () => {
    nextQuote = () => memoQuote({ chunks: [], total: 0, subtotal: 0, taxAmount: 0 });
    renderForm();
    wait(DEBOUNCE);
    expect(mockQuoteMutate).toHaveBeenCalledTimes(1);
    expect(mode("Products", true)).toBeTruthy();
    expect(screen.queryByTestId("return-summary")).toBeNull();
    expect(
      (screen.getByRole("button", { name: /^give credit$/i }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  it("ORDERLESS_INVOICES says the credit is an amount only", async () => {
    nextQuote = () => memoQuote({ carryingOrderId: null, noProductsReason: "ORDERLESS_INVOICES" });
    renderForm();
    await addProduct();
    expect(
      screen.getByText(
        "Acme's invoices have no stock behind them, so this credit is an amount only.",
      ),
    ).toBeTruthy();
  });

  it("TEST B: a quote with no carryingOrderId key is a failed quote: Save stays off, the error shows, no switch", async () => {
    nextQuote = () => {
      const q = memoQuote();
      delete q.carryingOrderId;
      delete q.noProductsReason;
      return q;
    };
    renderForm();
    await addProduct();
    expect(screen.getByText("Couldn't work out the credit. Please try again.")).toBeTruthy();
    expect(mode("Products", true)).toBeTruthy();
    expect(
      (screen.getByRole("button", { name: /^give.*credit$/i }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });
});

describe("test 8: who sees what", () => {
  it("offers both modes with every group held, and Products works with every add-on off", async () => {
    renderForm();
    expect(mode("Products")).toBeTruthy();
    expect(mode("Just an amount")).toBeTruthy();
    await addProduct();
    expect((giveButton() as HTMLButtonElement).disabled).toBe(false); // the memo door has no add-on gate
  });

  it("Orders denied: no Products, and the line says why", () => {
    mockDenied = ["ORDERS"];
    renderForm();
    expect(screen.queryByRole("button", { name: "Products" })).toBeNull();
    expect(screen.getByText("Products need Orders access. Ask your manager.")).toBeTruthy();
    expect(mode("Just an amount", true)).toBeTruthy();
  });

  it("Finance denied: neither mode is offered", () => {
    mockDenied = ["FINANCE"];
    renderForm();
    expect(screen.queryByRole("button", { name: "Products" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Just an amount" })).toBeNull();
  });
});

describe("test 9: Just an amount", () => {
  async function fillAmount(amount: string, openBalance?: number) {
    renderForm({ customer: { ...ACME, openBalance } });
    fireEvent.click(mode("Just an amount"));
    fireEvent.change(screen.getByPlaceholderText("0.00"), { target: { value: amount } });
    fireEvent.change(screen.getByPlaceholderText(/reason/i), { target: { value: "Goodwill" } });
    fireEvent.click(screen.getByRole("button", { name: /^continue$/i }));
  }

  it("confirms 'Give Acme $708.00 credit?' and posts today's POST /credit-notes unchanged", async () => {
    await fillAmount("708", 1000);
    expect(screen.getByText("Give Acme $708.00 credit?")).toBeTruthy();
    expect(screen.queryByText(/more than Acme owes/i)).toBeNull();
    expect(mockCnMutate).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: /^give credit$/i }));
    expect(mockCnMutate).toHaveBeenCalledTimes(1);
    expect(mockCnMutate.mock.calls[0][0]).toMatchObject({
      customerId: "cust-1",
      amount: 708,
      reason: "Goodwill",
    });
    expect(mockCreateMutate).not.toHaveBeenCalled();
  });

  it("above the open balance the confirm adds 'This is more than Acme owes ($500.00).'", async () => {
    await fillAmount("708", 500);
    expect(screen.getByText("This is more than Acme owes ($500.00).")).toBeTruthy();
  });
});

describe("m5: a refused 'Just an amount' credit says why, inline, not in a generic toast", () => {
  async function toConfirm() {
    renderForm({ customer: { ...ACME, openBalance: 500 } });
    fireEvent.click(mode("Just an amount"));
    fireEvent.change(screen.getByPlaceholderText("0.00"), { target: { value: "50" } });
    fireEvent.change(screen.getByPlaceholderText(/reason/i), { target: { value: "Goodwill" } });
    fireEvent.click(screen.getByRole("button", { name: /^continue$/i }));
    fireEvent.click(screen.getByRole("button", { name: /^give credit$/i }));
  }

  it("the over-the-invoice cap shows its fixed sentence and returns to the form", async () => {
    mockCnMutate.mockImplementationOnce((_dto, opts) =>
      opts.onError({ response: { status: 400, data: { code: "CREDIT_NOTE_OVER_HEADROOM" } } }),
    );
    await toConfirm();
    expect(
      screen.getByText("That amount is more than the source invoice still allows to be credited."),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: /^continue$/i })).toBeTruthy();
    expect(screen.queryByText("Failed to create credit memo")).toBeNull();
  });

  it("a plan-gate refusal says credit memos are not in the plan, the same line as Products", async () => {
    mockCnMutate.mockImplementationOnce((_dto, opts) =>
      opts.onError({
        response: { status: 403, data: { code: "PLAN_GATE", flag: "flag.credit_notes" } },
      }),
    );
    await toConfirm();
    expect(screen.getByRole("alert").textContent).toBe(
      "Credit memos aren't included in your current plan.",
    );
    expect(screen.queryByText(/try again/i)).toBeNull();
  });

  it("PLAN_GATE_UNAVAILABLE says the plan could not be checked", async () => {
    mockCnMutate.mockImplementationOnce((_dto, opts) =>
      opts.onError({ response: { status: 403, data: { code: "PLAN_GATE_UNAVAILABLE" } } }),
    );
    await toConfirm();
    expect(screen.getByRole("alert").textContent).toBe("Couldn't check your plan. Try again.");
  });

  it("any other refusal reads as one plain line", async () => {
    mockCnMutate.mockImplementationOnce((_dto, opts) =>
      opts.onError({ response: { status: 500, data: {} } }),
    );
    await toConfirm();
    expect(screen.getByText("Couldn't create the credit memo. Please try again.")).toBeTruthy();
  });
});

describe("test 10: the done line", () => {
  const saved = {
    id: "ret-1",
    orderId: "order-carry",
    customerId: "cust-1",
    creditNoteId: "cn-1",
  };
  async function save() {
    renderForm();
    await addProduct();
    fireEvent.click(giveButton());
    act(() => mockCreateMutate.mock.calls[0][1].onSuccess(saved));
  }

  it("goods credited before (W-3008): the form says why it gives less, and the save says its own amount", async () => {
    nextQuote = () => memoQuote({ total: 100, alreadyCredited: 25.08 });
    renderForm();
    await addProduct();
    expect(
      screen.getByText(/\$25\.08 was already credited, so it isn't given again\./),
    ).toBeTruthy();
    fireEvent.click(giveButton());
    mockSavedMemo = { id: "cn-1", amount: 90, amountUsed: 0 };
    const answer = { ...saved, alreadyCredited: 35.08 }; // one more memo since the form
    act(() => mockCreateMutate.mock.calls[0][1].onSuccess(answer));
    expect(screen.getByText(/\$90\.00 credit given\./)).toBeTruthy();
    expect(screen.getByText(/\$35\.08 was already credited/)).toBeTruthy();
    expect(screen.queryByText(/\$25\.08/)).toBeNull();
  });

  it("reads the saved memo: credit given, what came off, what is on the account", async () => {
    mockSavedMemo = { id: "cn-1", amount: 125.08, amountUsed: 100 };
    await save();
    expect(screen.getByText(/\$125\.08 credit given\./)).toBeTruthy();
    expect(screen.getByText(/\$100\.00 came off/)).toBeTruthy();
    expect(screen.getByText(/\$25\.08 is on Acme's account\./)).toBeTruthy();
  });

  it("with nothing applied it says 'It's on Acme's account.' and links to the memo to use it", async () => {
    mockSavedMemo = { id: "cn-1", amount: 125.08, amountUsed: 0 };
    await save();
    expect(screen.getByText(/It's on Acme's account\./)).toBeTruthy();
    expect(screen.queryByText(/came off/)).toBeNull();
    expect(screen.getByRole("link", { name: "Use on an invoice" }).getAttribute("href")).toBe(
      "/credit-notes/cn-1",
    );
  });
});

describe("R-1525 L3: 'Use on an invoice' only while credit is left", () => {
  it("is not offered when the memo was used up in full", async () => {
    mockSavedMemo = { id: "cn-1", amount: 125.08, amountUsed: 125.08 };
    renderForm();
    await addProduct();
    fireEvent.click(giveButton());
    act(() =>
      mockCreateMutate.mock.calls[0][1].onSuccess({
        id: "ret-1",
        orderId: "order-carry",
        customerId: "cust-1",
        creditNoteId: "cn-1",
      }),
    );
    expect(screen.getByText(/\$125\.08 came off/)).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Use on an invoice" })).toBeNull();
  });
});

describe("test 13: a price above the quoted price", () => {
  it("is refused before save with the way out, and the control switches to 'Just an amount'", async () => {
    mockRole = "OPERATOR";
    renderForm();
    await addProduct();
    fireEvent.click(screen.getByRole("button", { name: /options for widget/i }));
    fireEvent.change(screen.getByLabelText(/^credit price$/i), { target: { value: "3" } });
    expect(
      screen.getByText(/You can lower this price, not raise it\. To give more, use/),
    ).toBeTruthy();
    expect(
      (screen.getByRole("button", { name: /^give.*credit$/i }) as HTMLButtonElement).disabled,
    ).toBe(true);
    fireEvent.click(screen.getByTestId("price-raise-switch"));
    expect(mode("Just an amount", true)).toBeTruthy();
  });
});

describe("m1 (deviation 5): the server's own over-the-price refusal reads like the form's, never 'return'", () => {
  const overCap = () => ({
    response: {
      status: 400,
      data: {
        code: "RETURN_CREDIT_OVER_CAP",
        productId: "prod-1",
        message:
          "Widget: a credit price can only be lowered — the most this return can credit is $2.00 per unit.",
      },
    },
  });
  const RAISE = /You can lower this price, not raise it\. To give more, use Just an amount\./;

  it("a quote refused as over the cap shows the form's sentence, not the server's", async () => {
    mockRole = "OPERATOR";
    renderForm();
    await addProduct();
    mockQuoteMutate.mockImplementation((_dto, opts) => opts?.onError?.(overCap()));
    fireEvent.click(screen.getByRole("button", { name: /options for widget/i }));
    fireEvent.change(screen.getByLabelText(/^credit price$/i), { target: { value: "1.5" } });
    fireEvent.change(screen.getByLabelText(/why the lower price/i), {
      target: { value: "Damaged in the box" },
    });
    wait(DEBOUNCE);
    expect(screen.getByText(RAISE)).toBeTruthy();
    expect(screen.queryByText(/this return can credit/i)).toBeNull();
  });

  it("a save refused as over the cap shows the same sentence", async () => {
    renderForm();
    await addProduct();
    mockCreateMutate.mockImplementationOnce((_body, opts) => opts.onError(overCap()));
    fireEvent.click(giveButton());
    expect(screen.getByText(RAISE)).toBeTruthy();
    expect(screen.queryByText(/this return can credit/i)).toBeNull();
  });
});

describe("the seam: InlineReturnSection without quoteMutation", () => {
  it("still posts the gated /returns/inline/quote hook, not the memo one", async () => {
    renderWithProviders(<InlineReturnSection customerId="cust-1" />);
    fireEvent.change(screen.getByLabelText(/add another product/i), { target: { value: "wid" } });
    fireEvent.click(await screen.findByRole("button", { name: "Widget" }));
    wait(DEBOUNCE);
    expect(mockInlineQuoteMutate).toHaveBeenCalledTimes(1);
    expect(mockQuoteMutate).not.toHaveBeenCalled();
  });
});

// ─── B1660 PR-3c (web half): credit against one invoice ───────────────────────────────────────────────────
const INV104 = { id: "inv-1", invoiceNumber: "INV-104", orderId: "order-1", status: "SENT" };
const INV105 = { id: "inv-2", invoiceNumber: "INV-105", orderId: "order-2", status: "SENT" };
const INV_NOSTOCK = { id: "inv-3", invoiceNumber: "INV-106", status: "SENT" }; // no order behind it
function invLine(over: Record<string, unknown> = {}) {
  return {
    invoiceItemId: "ii-1",
    invoiceNumber: "INV-104",
    productId: "prod-1",
    leftToCredit: 3,
    ...over,
  };
}
function seedInvoice(
  invoiceLines: ReturnType<typeof invLine>[],
  list: typeof mockInvoiceList = [INV104, INV105],
) {
  mockInvoiceList = list;
  mockInvoiceDetail = {
    id: "inv-1",
    items: [
      {
        id: "ii-1",
        productId: "prod-1",
        product: { id: "prod-1", name: "Widget" },
        description: "Widget",
        qty: 3,
        subtotal: 120,
      },
      {
        id: "ii-2",
        productId: "prod-2",
        product: { id: "prod-2", name: "Gadget" },
        description: "Gadget",
        qty: 2,
        subtotal: 80,
      },
    ],
  };
  nextQuote = (dto) =>
    memoQuote(
      dto.sourceOrderId
        ? { invoiceLines, carryingOrderId: dto.sourceOrderId }
        : { invoiceLines: undefined },
    );
}
const forInvoice = () => screen.getByLabelText(/^for invoice$/i) as HTMLSelectElement;
const lastQuoteDto = () => mockQuoteMutate.mock.calls[mockQuoteMutate.mock.calls.length - 1][0];

describe("PR-3c test 1/2: opened for an invoice", () => {
  it("shows the invoice in 'For invoice' and lists its lines with 'up to N'; a used-up line is greyed 'Credited before'", () => {
    seedInvoice([
      invLine(),
      invLine({ invoiceItemId: "ii-2", productId: "prod-2", leftToCredit: 0 }),
    ]);
    renderForm({ invoice: { id: "inv-1", invoiceNumber: "INV-104", orderId: "order-1" } });
    wait(DEBOUNCE);
    expect(forInvoice().value).toBe("inv-1");
    expect(screen.getByTestId("invoice-line-ii-1").textContent).toMatch(/Widget.*up to 3/);
    const used = screen.getByTestId("invoice-line-ii-2");
    expect(used.textContent).toMatch(/Gadget.*Credited before/);
    expect(used.className).toContain("text-navy/50");
  });

  it("with no invoice, there is no list and the field reads None", () => {
    seedInvoice([invLine()]);
    renderForm();
    wait(DEBOUNCE);
    expect(forInvoice().value).toBe("");
    expect(screen.queryByTestId("invoice-line-ii-1")).toBeNull();
  });
});

describe("PR-3c test 3: the quote and the capture carry the invoice's order", () => {
  it("sends sourceOrderId on every quote and on the save", async () => {
    seedInvoice([invLine()]);
    renderForm({ invoice: { id: "inv-1", invoiceNumber: "INV-104", orderId: "order-1" } });
    await addProduct("Widget");
    expect(lastQuoteDto().sourceOrderId).toBe("order-1");
    fireEvent.click(giveButton());
    expect(mockCreateMutate.mock.calls[0][0]).toMatchObject({
      sourceOrderId: "order-1",
      orderId: "order-1",
    });
  });
});

describe("PR-3c test 4: changing the invoice drops nothing", () => {
  it("None to an invoice: a line on it stays; a line not on it says it is not on the invoice and blocks Save", async () => {
    seedInvoice([invLine()]);
    renderForm();
    await addProduct("Widget");
    await addProduct("Gadget");
    fireEvent.change(forInvoice(), { target: { value: "inv-1" } });
    wait(DEBOUNCE);
    expect(lastQuoteDto().sourceOrderId).toBe("order-1");
    expect(screen.getAllByLabelText(/back on the shelf/i)).toHaveLength(2); // both products still there
    // R-1612: the sentence names the product and the invoice and says what to do; Save stays off.
    const words = screen.getByText(
      "Gadget isn't on INV-104. Remove it, or set For invoice to None.",
    );
    expect(words.className).toContain("text-danger");
    expect(screen.queryByText("Not on this invoice")).toBeNull();
    expect((giveButton() as HTMLButtonElement).disabled).toBe(true);
    // ...and picking None clears it and turns Save back on.
    fireEvent.change(forInvoice(), { target: { value: "" } });
    wait(DEBOUNCE);
    expect(screen.queryByText(/isn't on INV-104/)).toBeNull();
    expect((giveButton() as HTMLButtonElement).disabled).toBe(false);
  });

  it("an invoice back to None: the caps go and the lines are quoted again without the order", async () => {
    seedInvoice([invLine()]);
    renderForm({ invoice: { id: "inv-1", invoiceNumber: "INV-104", orderId: "order-1" } });
    await addProduct("Widget");
    mockQuoteMutate.mockClear();
    fireEvent.change(forInvoice(), { target: { value: "" } });
    wait(DEBOUNCE);
    expect(mockQuoteMutate).toHaveBeenCalled();
    expect(lastQuoteDto().sourceOrderId).toBeUndefined();
    expect(screen.queryByTestId("invoice-line-ii-1")).toBeNull();
    expect(screen.getAllByLabelText(/back on the shelf/i)).toHaveLength(1);
  });
});

describe("PR-3c test 5: an invoice with no order behind it", () => {
  it("lands on 'Just an amount' and says it is an amount only", () => {
    seedInvoice([], [INV_NOSTOCK]);
    renderForm({ invoice: { id: "inv-3", invoiceNumber: "INV-106", orderId: null } });
    wait(DEBOUNCE);
    expect(mode("Just an amount", true)).toBeTruthy();
    expect(
      screen.getByText("INV-106 has no stock behind it, so this credit is an amount only."),
    ).toBeTruthy();
  });
});

describe("R-1593: the headroom refusal the quote carries", () => {
  const refusal = {
    code: "RETURN_REFUND_OVER_LINE_HEADROOM",
    message: "server words, never shown",
    productId: "prod-1",
    requested: 100,
    remaining: 40,
  };

  it("shows 'Only $40.00 of credit is left on this line' on that product and leaves Save disabled", async () => {
    nextQuote = () => memoQuote({ headroomRefusal: refusal });
    renderForm();
    await addProduct("Widget");
    expect(screen.getByText("Only $40.00 of credit is left on this line.")).toBeTruthy();
    expect(screen.queryByText(/server words/)).toBeNull();
    expect((giveButton() as HTMLButtonElement).disabled).toBe(true);
  });

  it("clears on the next quote: the line goes and Save is back", async () => {
    nextQuote = () => memoQuote({ headroomRefusal: refusal });
    renderForm();
    await addProduct("Widget");
    nextQuote = () => memoQuote({ headroomRefusal: null });
    setQty("2");
    wait(DEBOUNCE);
    expect(screen.queryByText(/of credit is left on this line/)).toBeNull();
    expect((giveButton() as HTMLButtonElement).disabled).toBe(false);
  });

  it("the order-wide pool reads as the sale's, not a line's", async () => {
    nextQuote = () =>
      memoQuote({ headroomRefusal: { ...refusal, productId: undefined, orderBound: true } });
    renderForm();
    await addProduct("Widget");
    expect(screen.getByText("Only $40.00 of credit is left on this sale.")).toBeTruthy();
    expect((giveButton() as HTMLButtonElement).disabled).toBe(true);
  });
});

// ─── B1660 PR-3c2 (R-1594): the #5043 beta follow-ups, each opt-in for the memo form only ───────────────
describe("R-1594 item 3: no default reason on the memo form", () => {
  it("an untouched memo cannot be saved and no shelf box is ticked", async () => {
    renderForm();
    await addProduct("Widget", "wid", null);
    expect((screen.getByLabelText("Why?") as HTMLSelectElement).value).toBe("");
    expect(screen.getByRole("option", { name: "Choose a reason" })).toBeTruthy();
    expect(shelfTicks().every((t) => !t.checked)).toBe(true);
    expect((giveButton() as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByText("Back to stock")).toBeNull(); // the line does not claim a stock outcome yet
  });

  it("Damaged leaves the boxes unticked and Save is back; Excess ticks them; a hand tick is kept", async () => {
    renderForm();
    await addProduct("Widget", "wid", null);
    fireEvent.change(screen.getByLabelText("Why?"), { target: { value: "DAMAGED" } });
    expect(shelfTicks().every((t) => !t.checked)).toBe(true);
    expect((giveButton() as HTMLButtonElement).disabled).toBe(false);
    fireEvent.change(screen.getByLabelText("Why?"), { target: { value: DEFAULT_RETURN_REASON } });
    expect(shelfTicks().every((t) => t.checked)).toBe(true);
    fireEvent.click(shelfTicks()[0]); // the clerk's own tick off
    fireEvent.change(screen.getByLabelText("Why?"), { target: { value: "DAMAGED" } });
    fireEvent.change(screen.getByLabelText("Why?"), { target: { value: DEFAULT_RETURN_REASON } });
    expect(shelfTicks()[0].checked).toBe(false);
  });

  it("every other host keeps the default reason (the shared default is unchanged)", () => {
    renderWithProviders(<InlineReturnSection customerId="cust-1" />);
    expect((screen.getByLabelText(/reason for all items/i) as HTMLSelectElement).value).toBe(
      DEFAULT_RETURN_REASON,
    );
    expect(screen.queryByRole("option", { name: "Choose a reason" })).toBeNull();
  });
});

describe("R-1594 item 1: the results list is brought into view when it opens", () => {
  const scrollIntoView = jest.fn();
  beforeEach(() => {
    scrollIntoView.mockClear();
    Element.prototype.scrollIntoView = scrollIntoView;
  });
  afterEach(() => {
    delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
  });

  it("the memo form scrolls it into view once, block nearest", async () => {
    renderForm();
    fireEvent.change(screen.getByLabelText(/add another product/i), { target: { value: "wid" } });
    await screen.findByRole("button", { name: "Widget" });
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
    expect(scrollIntoView).toHaveBeenCalledWith({ block: "nearest" });
  });

  it("a default host never scrolls", async () => {
    renderWithProviders(<InlineReturnSection customerId="cust-1" />);
    fireEvent.change(screen.getByLabelText(/add another product/i), { target: { value: "wid" } });
    await screen.findByRole("button", { name: "Widget" });
    expect(scrollIntoView).not.toHaveBeenCalled();
  });
});

describe("R-1594 item 2: the shelf boxes name their product in visible text", () => {
  it("with two lines, each box is found by its visible label", async () => {
    renderForm();
    await addProduct("Widget");
    await addProduct("Gadget");
    expect(screen.getByLabelText("Back on the shelf: Widget")).toBeTruthy();
    expect(screen.getByLabelText("Back on the shelf: Gadget")).toBeTruthy();
    expect(screen.getByText("Back on the shelf: Widget").className).not.toContain("sr-only");
  });
});

describe("R-1594 item 4: a raised price is refused once", () => {
  it("shows the form's one refusal and no 'Why the lower price?' box", async () => {
    mockRole = "OPERATOR";
    renderForm();
    await addProduct();
    mockQuoteMutate.mockImplementation((_dto, opts) =>
      opts?.onError?.({
        response: {
          status: 400,
          data: { code: "RETURN_CREDIT_OVER_CAP", message: "server words" },
        },
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: /options for widget/i }));
    fireEvent.change(screen.getByLabelText(/^credit price$/i), { target: { value: "3" } });
    wait(DEBOUNCE);
    expect(screen.getAllByText(/You can lower this price, not raise it/)).toHaveLength(1);
    expect(screen.getByTestId("price-raise-switch")).toBeTruthy(); // the one that stays has the exit
    expect(screen.queryByLabelText(/why the lower price/i)).toBeNull();
  });

  it("a lower price still asks why", async () => {
    mockRole = "OPERATOR";
    renderForm();
    await addProduct();
    fireEvent.click(screen.getByRole("button", { name: /options for widget/i }));
    fireEvent.change(screen.getByLabelText(/^credit price$/i), { target: { value: "1.5" } });
    expect(screen.getByLabelText(/why the lower price/i)).toBeTruthy();
  });
});

describe("R-1594 item 5a: the done line names the memo and always offers 'View credit memo'", () => {
  const saved = { id: "ret-1", orderId: "order-carry", customerId: "cust-1", creditNoteId: "cn-1" };
  async function save() {
    renderForm();
    await addProduct();
    fireEvent.click(giveButton());
    act(() => mockCreateMutate.mock.calls[0][1].onSuccess(saved));
  }

  it("reads 'CN-2026-0114 · $17.00 credit given.' with a link while credit is left", async () => {
    mockSavedMemo = { id: "cn-1", creditNoteNumber: "CN-2026-0114", amount: 17, amountUsed: 0 };
    await save();
    expect(screen.getByText("CN-2026-0114 · $17.00 credit given.")).toBeTruthy();
    expect(screen.getByRole("link", { name: "View credit memo" }).getAttribute("href")).toBe(
      "/credit-notes/cn-1",
    );
  });

  it("still offers 'View credit memo' once the memo is used up in full", async () => {
    mockSavedMemo = { id: "cn-1", creditNoteNumber: "CN-2026-0114", amount: 17, amountUsed: 17 };
    await save();
    expect(screen.queryByRole("link", { name: "Use on an invoice" })).toBeNull();
    expect(screen.getByRole("link", { name: "View credit memo" })).toBeTruthy();
  });
});

// ─── R-1610 M-1 (#5061 FAIL): one invoice choice, owned by the form, in both modes ───────────────────────────
describe("R-1610 M-1: 'Just an amount' keeps the form's invoice", () => {
  const invoicePickers = () =>
    screen
      .queryAllByRole("combobox")
      .filter((el) => within(el).queryByRole("option", { name: "None" }));
  function saveAmount() {
    fireEvent.change(screen.getByPlaceholderText("0.00"), { target: { value: "50" } });
    fireEvent.change(screen.getByPlaceholderText(/reason/i), { target: { value: "Goodwill" } });
    fireEvent.click(screen.getByRole("button", { name: /^continue$/i }));
    fireEvent.click(screen.getByRole("button", { name: /^give credit$/i }));
  }

  it("(a) Give credit on an order-less invoice: the amount save carries that invoice", () => {
    seedInvoice([], [INV_NOSTOCK]);
    renderForm({ invoice: { id: "inv-3", invoiceNumber: "INV-106", orderId: null } });
    wait(DEBOUNCE);
    saveAmount();
    expect(mockCnMutate.mock.calls[0][0]).toMatchObject({
      customerId: "cust-1",
      invoiceId: "inv-3",
    });
  });

  it("(b) Products with an invoice picked, then Just an amount: the save carries it", () => {
    seedInvoice([invLine()]);
    renderForm({ invoice: { id: "inv-1", invoiceNumber: "INV-104", orderId: "order-1" } });
    wait(DEBOUNCE);
    fireEvent.click(mode("Just an amount"));
    saveAmount();
    expect(mockCnMutate.mock.calls[0][0]).toMatchObject({ invoiceId: "inv-1" });
  });

  it("(b2) an invoice picked while on Just an amount is the one saved", () => {
    seedInvoice([invLine()]);
    renderForm();
    wait(DEBOUNCE);
    fireEvent.click(mode("Just an amount"));
    fireEvent.change(forInvoice(), { target: { value: "inv-2" } });
    saveAmount();
    expect(mockCnMutate.mock.calls[0][0]).toMatchObject({ invoiceId: "inv-2" });
  });

  it("(c) exactly one invoice picker on screen in each mode", () => {
    seedInvoice([invLine()]);
    renderForm({ invoice: { id: "inv-1", invoiceNumber: "INV-104", orderId: "order-1" } });
    wait(DEBOUNCE);
    expect(invoicePickers()).toHaveLength(1);
    fireEvent.click(mode("Just an amount"));
    expect(invoicePickers()).toHaveLength(1);
  });

  it("one status rule: void, draft and written-off invoices are not offered, in either mode", () => {
    seedInvoice(
      [invLine()],
      [
        INV104,
        { id: "inv-v", invoiceNumber: "INV-V", orderId: "o", status: "VOID" },
        { id: "inv-d", invoiceNumber: "INV-D", orderId: "o", status: "DRAFT" },
        { id: "inv-w", invoiceNumber: "INV-W", orderId: "o", status: "WRITTEN_OFF" },
      ],
    );
    renderForm();
    wait(DEBOUNCE);
    for (const label of ["Products", "Just an amount"]) {
      fireEvent.click(mode(label));
      const names = invoicePickers().flatMap((el) =>
        within(el)
          .getAllByRole("option")
          .map((o) => o.textContent ?? ""),
      );
      expect(names.join(" ")).toContain("INV-104");
      expect(names.join(" ")).not.toMatch(/INV-V|INV-D|INV-W/);
    }
  });
});

// ─── R-1613 (#5061 forks): "For invoice" is locked while the amount pane confirms; the confirm names the invoice ─
describe("R-1613: the invoice cannot change on the amount confirm step", () => {
  function toConfirm() {
    fireEvent.click(mode("Just an amount"));
    fireEvent.change(screen.getByPlaceholderText("0.00"), { target: { value: "50" } });
    fireEvent.change(screen.getByPlaceholderText(/reason/i), { target: { value: "Goodwill" } });
    fireEvent.click(screen.getByRole("button", { name: /^continue$/i }));
  }

  it("names the invoice in the confirm, disables 'For invoice' there, and enables it again after Back", () => {
    seedInvoice([invLine()]);
    renderForm({ invoice: { id: "inv-1", invoiceNumber: "INV-104", orderId: "order-1" } });
    wait(DEBOUNCE);
    expect(forInvoice().disabled).toBe(false);
    toConfirm();
    expect(screen.getByText("Give Acme $50.00 credit for INV-104?")).toBeTruthy();
    expect(forInvoice().disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: /^back$/i }));
    expect(forInvoice().disabled).toBe(false);
  });

  it("a refused save returns the pane to its entry step, and 'For invoice' is enabled again", () => {
    seedInvoice([invLine()]);
    renderForm({ invoice: { id: "inv-1", invoiceNumber: "INV-104", orderId: "order-1" } });
    wait(DEBOUNCE);
    mockCnMutate.mockImplementationOnce((_dto, opts) =>
      opts.onError({ response: { status: 500, data: {} } }),
    );
    toConfirm();
    expect(forInvoice().disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: /^give credit$/i }));
    expect(screen.getByRole("button", { name: /^continue$/i })).toBeTruthy(); // back on the entry step
    expect(forInvoice().disabled).toBe(false);
  });

  it("switching mode while the pane confirms unmounts it and unlocks 'For invoice'", () => {
    seedInvoice([invLine()]);
    renderForm({ invoice: { id: "inv-1", invoiceNumber: "INV-104", orderId: "order-1" } });
    wait(DEBOUNCE);
    toConfirm();
    expect(forInvoice().disabled).toBe(true);
    fireEvent.click(mode("Products")); // the pane unmounts mid-confirm
    expect(screen.queryByText(/credit for INV-104\?/)).toBeNull();
    expect(forInvoice().disabled).toBe(false);
  });

  it("with no invoice the confirm says nothing about one", () => {
    seedInvoice([invLine()]);
    renderForm();
    wait(DEBOUNCE);
    toConfirm();
    expect(screen.getByText("Give Acme $50.00 credit?")).toBeTruthy();
  });
});

// ─── pc-6 LOW 2 (#5061): "Credit specific lines" in Just an amount saves the line linkage ───────────────────────
describe("'Credit specific lines': the save carries the picked lines", () => {
  it("a picked invoice line goes out as items [{ invoiceItemId, amount }] and sets the amount", () => {
    seedInvoice([invLine()]);
    renderForm({ invoice: { id: "inv-1", invoiceNumber: "INV-104", orderId: "order-1" } });
    wait(DEBOUNCE);
    fireEvent.click(mode("Just an amount"));
    expect(screen.getByText("Credit specific lines")).toBeTruthy();
    fireEvent.click(screen.getAllByRole("checkbox")[0]); // Widget, line total 120
    fireEvent.change(screen.getByPlaceholderText(/reason/i), { target: { value: "Goodwill" } });
    fireEvent.click(screen.getByRole("button", { name: /^continue$/i }));
    expect(screen.getByText("Give Acme $120.00 credit for INV-104?")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /^give credit$/i }));
    expect(mockCnMutate.mock.calls[0][0]).toMatchObject({
      invoiceId: "inv-1",
      amount: 120,
      items: [{ invoiceItemId: "ii-1", amount: 120 }],
    });
  });

  it("with no line picked it is a lump sum: no items", () => {
    seedInvoice([invLine()]);
    renderForm({ invoice: { id: "inv-1", invoiceNumber: "INV-104", orderId: "order-1" } });
    wait(DEBOUNCE);
    fireEvent.click(mode("Just an amount"));
    fireEvent.change(screen.getByPlaceholderText("0.00"), { target: { value: "50" } });
    fireEvent.change(screen.getByPlaceholderText(/reason/i), { target: { value: "Goodwill" } });
    fireEvent.click(screen.getByRole("button", { name: /^continue$/i }));
    fireEvent.click(screen.getByRole("button", { name: /^give credit$/i }));
    expect(mockCnMutate.mock.calls[0][0].items).toBeUndefined();
  });
});

// ─── r2-a BETA (#5061): switching the invoice is not a dead end and never drops typed lines in silence ─────────
describe("r2-a BETA: switching the invoice A to B to an order-less C", () => {
  const optionNames = () => Array.from(forInvoice().options).map((o) => o.textContent ?? "");

  it("the invoice the form was opened from stays in the list after a switch, so it can be picked again", async () => {
    seedInvoice([invLine()], [INV104, INV105, INV_NOSTOCK]);
    renderForm({ invoice: { id: "inv-1", invoiceNumber: "INV-104", orderId: "order-1" } });
    await addProduct("Widget");
    fireEvent.change(forInvoice(), { target: { value: "inv-2" } });
    wait(DEBOUNCE);
    expect(optionNames()).toContain("INV-104");
    fireEvent.change(forInvoice(), { target: { value: "inv-1" } });
    expect(forInvoice().value).toBe("inv-1");
  });

  it("switching to an order-less invoice does not drop the typed lines in silence", async () => {
    seedInvoice([invLine()], [INV104, INV105, INV_NOSTOCK]);
    renderForm({ invoice: { id: "inv-1", invoiceNumber: "INV-104", orderId: "order-1" } });
    await addProduct("Widget");
    fireEvent.change(forInvoice(), { target: { value: "inv-2" } });
    wait(DEBOUNCE);
    fireEvent.change(forInvoice(), { target: { value: "inv-3" } });
    wait(DEBOUNCE);
    // said where the eye is (R-1614): one status line under "For invoice"
    expect(screen.getByText(/Your product lines are kept/).getAttribute("role")).toBe("status");
  });

  it("no hint about another invoice's lines is left on screen under an order-less invoice", async () => {
    seedInvoice([invLine()], [INV104, INV105, INV_NOSTOCK]);
    renderForm({ invoice: { id: "inv-1", invoiceNumber: "INV-104", orderId: "order-1" } });
    await addProduct("Widget");
    fireEvent.change(forInvoice(), { target: { value: "inv-2" } });
    wait(DEBOUNCE);
    fireEvent.change(forInvoice(), { target: { value: "inv-3" } });
    wait(DEBOUNCE);
    expect(screen.queryAllByTestId(/^invoice-line-/)).toHaveLength(0);
    expect(screen.queryByText(/A line on INV-105/)).toBeNull();
  });
});

// ─── R-1614 (#5061 BETA FAIL, plan-w1504): the typed lines and the opened invoice belong to the form ─────────────
describe("R-1614: lines and the opened invoice survive every switch", () => {
  const KEPT_ORDERLESS =
    "Your product lines are kept. To credit them, pick an invoice with stock, or None.";
  const KEPT_MANUAL = "Your product lines are kept. Switch back to Products to credit them.";
  const openFromA = () =>
    renderForm({ invoice: { id: "inv-1", invoiceNumber: "INV-104", orderId: "order-1" } });

  it("T1: open from INV-A, pick INV-B: INV-A is still offered, and picking it again shows its list", () => {
    seedInvoice([invLine()], [INV104, INV105, INV_NOSTOCK]);
    openFromA();
    wait(DEBOUNCE);
    fireEvent.change(forInvoice(), { target: { value: "inv-2" } });
    wait(DEBOUNCE);
    const names = Array.from(forInvoice().options).map((o) => o.textContent);
    expect(names.filter((n) => n === "INV-104")).toHaveLength(1); // offered once, never twice
    expect(names.indexOf("INV-104")).toBeLessThan(names.indexOf("INV-105")); // the opened one first
    fireEvent.change(forInvoice(), { target: { value: "inv-1" } });
    wait(DEBOUNCE);
    expect(screen.getByTestId("invoice-line-ii-1").textContent).toMatch(/Widget.*up to 3/);
  });

  it("T2: Widget typed, then an order-less invoice: the lines are kept and said so, no stale hint; INV-A again shows them", async () => {
    seedInvoice([invLine()], [INV104, INV105, INV_NOSTOCK]);
    // the server's own answer for an order-less pick with nothing else to carry it: no carrying order at all
    const withOrder = nextQuote;
    nextQuote = (dto) =>
      dto.sourceOrderId
        ? withOrder(dto)
        : memoQuote({ carryingOrderId: null, noProductsReason: "ORDERLESS_INVOICES" });
    openFromA();
    await addProduct("Widget");
    fireEvent.change(forInvoice(), { target: { value: "inv-3" } });
    wait(DEBOUNCE);
    expect(screen.getByText(KEPT_ORDERLESS).getAttribute("role")).toBe("status");
    expect(screen.queryByText(/A line on/)).toBeNull();
    expect(screen.queryAllByTestId(/^invoice-line-/)).toHaveLength(0);
    fireEvent.change(forInvoice(), { target: { value: "inv-1" } });
    wait(DEBOUNCE);
    // the ruling: picking INV-A again lands on Products with no extra click
    expect(screen.getAllByLabelText(/back on the shelf/i)).toHaveLength(1);
    expect(screen.queryByText(KEPT_ORDERLESS)).toBeNull();
    expect(screen.queryByText(KEPT_MANUAL)).toBeNull();
  });

  it("T3: Products, then Just an amount, then Products keeps the lines; in between the manual sentence shows", async () => {
    seedInvoice([invLine()]);
    openFromA();
    await addProduct("Widget");
    fireEvent.click(mode("Just an amount"));
    expect(screen.getByText(KEPT_MANUAL).getAttribute("role")).toBe("status");
    expect(screen.queryByText(KEPT_ORDERLESS)).toBeNull();
    fireEvent.click(mode("Products"));
    wait(DEBOUNCE);
    expect(screen.getAllByLabelText(/back on the shelf/i)).toHaveLength(1);
  });

  it("no kept-lines sentence when nothing was typed", () => {
    seedInvoice([invLine()]);
    openFromA();
    wait(DEBOUNCE);
    fireEvent.click(mode("Just an amount"));
    expect(screen.queryByText(KEPT_MANUAL)).toBeNull();
    expect(screen.queryByText(KEPT_ORDERLESS)).toBeNull();
  });

  it("T4: in amount mode with kept lines, the save is the credit-note create and never the memo create", async () => {
    seedInvoice([invLine()]);
    openFromA();
    await addProduct("Widget");
    fireEvent.click(mode("Just an amount"));
    fireEvent.change(screen.getByPlaceholderText("0.00"), { target: { value: "50" } });
    fireEvent.change(screen.getByPlaceholderText(/reason/i), { target: { value: "Goodwill" } });
    fireEvent.click(screen.getByRole("button", { name: /^continue$/i }));
    fireEvent.click(screen.getByRole("button", { name: /^give credit$/i }));
    expect(mockCnMutate).toHaveBeenCalledTimes(1);
    expect(mockCnMutate.mock.calls[0][0]).toMatchObject({ invoiceId: "inv-1", amount: 50 });
    expect(mockCnMutate.mock.calls[0][0].items).toBeUndefined();
    expect(mockCreateMutate).not.toHaveBeenCalled();
  });
});

// ─── R-1615 (#5061 BETA note, plan-w1504): an amount memo given "for INV-n" says it is unapplied, with a next step ─
describe("R-1615: an amount memo for an invoice says where the credit went", () => {
  function saveAmountFor(invoiceNumber?: string, status?: string) {
    mockCnMutate.mockImplementationOnce((_dto, opts) =>
      opts.onSuccess({ id: "cn-9", customerId: "cust-1", creditNoteNumber: "CN-0009" }),
    );
    mockSavedMemo = { id: "cn-9", creditNoteNumber: "CN-0009", amount: 50, amountUsed: 0 };
    const view = invoiceNumber
      ? renderForm({ invoice: { id: "inv-1", invoiceNumber, orderId: "order-1", status } })
      : renderForm();
    wait(DEBOUNCE);
    fireEvent.click(mode("Just an amount"));
    fireEvent.change(screen.getByPlaceholderText("0.00"), { target: { value: "50" } });
    fireEvent.change(screen.getByPlaceholderText(/reason/i), { target: { value: "Goodwill" } });
    fireEvent.click(screen.getByRole("button", { name: /^continue$/i }));
    fireEvent.click(screen.getByRole("button", { name: /^give credit$/i }));
    return view;
  }

  it("for INV-104: the sentence, a 'Use on INV-104' link to the memo's apply step, and Done closes it", () => {
    seedInvoice([invLine()]);
    const { onSuccess } = saveAmountFor("INV-104", "SENT");
    expect(onSuccess).not.toHaveBeenCalled(); // the clerk reads it first
    expect(
      screen.getByText("CN-0009 is on Acme's account. It isn't used on INV-104 yet."),
    ).toBeTruthy();
    const link = screen.getByRole("link", { name: "Use on INV-104" });
    expect(link.getAttribute("href")).toBe("/credit-notes/cn-9?applyTo=inv-1");
    fireEvent.click(screen.getByRole("button", { name: /^done$/i }));
    expect(onSuccess).toHaveBeenCalledWith("cn-9");
  });

  // R-1619 (pc-6 R-1625): the next step is offered only where the apply dialog and the server take the invoice.
  it("a PAID invoice: the account sentence alone, no 'isn't used', no 'Use on', and 'View credit memo'", () => {
    seedInvoice([invLine()]);
    const { onSuccess } = saveAmountFor("INV-104", "PAID");
    expect(onSuccess).not.toHaveBeenCalled();
    expect(screen.getByText("CN-0009 is on Acme's account.")).toBeTruthy();
    expect(screen.queryByText(/isn't used on/i)).toBeNull();
    expect(screen.queryByRole("link", { name: /^use on/i })).toBeNull();
    expect(screen.getByRole("link", { name: "View credit memo" }).getAttribute("href")).toBe(
      "/credit-notes/cn-9",
    );
    fireEvent.click(screen.getByRole("button", { name: /^done$/i }));
    expect(onSuccess).toHaveBeenCalledWith("cn-9");
  });

  it.each(["SENT", "VIEWED", "PARTIAL", "OVERDUE"])("a %s invoice keeps 'Use on'", (status) => {
    seedInvoice([invLine()]);
    saveAmountFor("INV-104", status);
    expect(screen.getByText(/isn't used on INV-104 yet\./)).toBeTruthy();
    expect(screen.getByRole("link", { name: "Use on INV-104" })).toBeTruthy();
    expect(screen.queryByRole("link", { name: "View credit memo" })).toBeNull();
  });

  it("an opened invoice with no status takes the PAID shape: it promises nothing", () => {
    seedInvoice([invLine()]);
    saveAmountFor("INV-104");
    expect(screen.getByText("CN-0009 is on Acme's account.")).toBeTruthy();
    expect(screen.queryByText(/isn't used on/i)).toBeNull();
    expect(screen.queryByRole("link", { name: /^use on/i })).toBeNull();
    expect(screen.getByRole("link", { name: "View credit memo" })).toBeTruthy();
  });

  it("with no invoice: neither line shows and the form finishes as before", () => {
    seedInvoice([invLine()]);
    const { onSuccess } = saveAmountFor();
    expect(screen.queryByText(/isn't used on/i)).toBeNull();
    expect(screen.queryByRole("link", { name: /^use on/i })).toBeNull();
    expect(onSuccess).toHaveBeenCalledWith("cn-9");
  });
});

// ─── B1660 PR-3d (R-1616, R-1652, R-1655): "Automatically apply credits" words ────────────────────────────────
describe("PR-3d: Automatically apply credits, the memo form's words", () => {
  const app = (invoiceNumber: string, applied: number, invoiceId = `id-${invoiceNumber}`) => ({
    invoiceId,
    invoiceNumber,
    applied,
  });
  const pass = (over: Record<string, unknown> = {}) => ({
    enabled: true,
    applications: [],
    remaining: 0,
    noUnpaidInvoices: false,
    held: false,
    ...over,
  });

  function fillAmount() {
    wait(DEBOUNCE);
    fireEvent.click(mode("Just an amount"));
    fireEvent.change(screen.getByPlaceholderText("0.00"), { target: { value: "50" } });
    fireEvent.change(screen.getByPlaceholderText(/reason/i), { target: { value: "Goodwill" } });
  }
  function saveAmount(
    result: unknown,
    props: Partial<React.ComponentProps<typeof CreditMemoForm>> = {},
  ) {
    mockCnMutate.mockImplementationOnce((_dto, opts) =>
      opts.onSuccess({
        id: "cn-9",
        customerId: "cust-1",
        creditNoteNumber: "CN-0009",
        autoApplyResult: result,
      }),
    );
    mockSavedMemo = { id: "cn-9", creditNoteNumber: "CN-0009", amount: 50, amountUsed: 0 };
    const view = renderForm(props);
    fillAmount();
    fireEvent.click(screen.getByRole("button", { name: /^continue$/i }));
    fireEvent.click(screen.getByRole("button", { name: /^give credit$/i }));
    return view;
  }
  const OLD = { id: "inv-0", invoiceNumber: "INV-090", status: "OVERDUE", issueDate: "2026-09-01" };
  const NEWER = {
    id: "inv-1",
    invoiceNumber: "INV-104",
    orderId: "order-1",
    status: "SENT",
    issueDate: "2026-11-01",
  };

  describe("before save (amount mode)", () => {
    it("OFF: no line", () => {
      seedInvoice([invLine()], [OLD, NEWER]);
      renderForm();
      wait(DEBOUNCE);
      fireEvent.click(mode("Just an amount"));
      expect(screen.queryByTestId("auto-apply-line")).toBeNull();
    });
    it("ON: says oldest unpaid first and names no invoice, not even the one the clerk opened", () => {
      mockAutoApplyOn = true;
      seedInvoice([invLine()], [NEWER, OLD]);
      renderForm({
        invoice: { id: "inv-1", invoiceNumber: "INV-104", orderId: "order-1", status: "SENT" },
      });
      wait(DEBOUNCE);
      fireEvent.click(mode("Just an amount"));
      expect(screen.getByTestId("auto-apply-line").textContent).toBe(
        "Automatically apply credits is on. This credit goes to Acme's oldest unpaid invoice first.",
      );
    });
    it("ON with nothing unpaid: says so", () => {
      mockAutoApplyOn = true;
      seedInvoice([invLine()], [{ id: "inv-p", invoiceNumber: "INV-050", status: "PAID" }]);
      renderForm();
      wait(DEBOUNCE);
      fireEvent.click(mode("Just an amount"));
      expect(screen.getByTestId("auto-apply-line").textContent).toMatch(/has no unpaid invoices/);
    });
    it("ON: the line is not shown on the Products tab", () => {
      mockAutoApplyOn = true;
      seedInvoice([invLine()], [OLD]);
      renderForm();
      wait(DEBOUNCE);
      expect(screen.queryByTestId("auto-apply-line")).toBeNull();
    });
  });

  describe("after an amount save", () => {
    it("two invoices read oldest first, with Done", () => {
      mockAutoApplyOn = true;
      seedInvoice([invLine()], [OLD, NEWER]);
      const { onSuccess } = saveAmount(
        pass({ applications: [app("INV-090", 30), app("INV-104", 20)] }),
      );
      expect(onSuccess).not.toHaveBeenCalled(); // the clerk reads where it went first
      expect(
        screen.getByText(
          "CN-0009 was used on INV-090, $30.00, and INV-104, $20.00 (oldest first).",
        ),
      ).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: /^done$/i }));
      expect(onSuccess).toHaveBeenCalledWith("cn-9");
    });
    it("shows the screen even when no invoice was chosen (nothing else says where it went)", () => {
      mockAutoApplyOn = true;
      seedInvoice([invLine()], [OLD]);
      const { onSuccess } = saveAmount(pass({ applications: [app("INV-090", 50)] }));
      expect(onSuccess).not.toHaveBeenCalled();
      expect(screen.getByText("CN-0009 was used on INV-090, $50.00.")).toBeTruthy();
      expect(screen.getByRole("link", { name: "View credit memo" })).toBeTruthy();
    });
    it("given from an OPEN INV-104 that older invoices took: 'wasn't used on', no Use on (the memo is fully applied), View credit memo (R-1657)", () => {
      mockAutoApplyOn = true;
      seedInvoice([invLine()], [OLD, NEWER]);
      saveAmount(pass({ applications: [app("INV-090", 50, "inv-0")] }), {
        invoice: { id: "inv-1", invoiceNumber: "INV-104", orderId: "order-1", status: "SENT" },
      });
      expect(
        screen.getByText("It wasn't used on INV-104 because older invoices are unpaid."),
      ).toBeTruthy();
      expect(screen.queryByRole("link", { name: /^use on/i })).toBeNull();
      expect(screen.getByRole("link", { name: "View credit memo" }).getAttribute("href")).toBe(
        "/credit-notes/cn-9",
      );
    });
    it("R-1627: given from an open INV-104 the pass skipped (money left over): no Use on, a held-back line", () => {
      mockAutoApplyOn = true;
      seedInvoice([invLine()], [OLD, NEWER]);
      saveAmount(pass({ applications: [app("INV-090", 30, "inv-0")], remaining: 20 }), {
        invoice: { id: "inv-1", invoiceNumber: "INV-104", orderId: "order-1", status: "SENT" },
      });
      expect(
        screen.getByText(
          "INV-104 can't take a credit right now (for example, a price review is open on it).",
        ),
      ).toBeTruthy();
      expect(screen.queryByText(/because older invoices are unpaid/)).toBeNull();
      expect(screen.queryByRole("link", { name: /^use on/i })).toBeNull();
      expect(screen.getByRole("link", { name: "View credit memo" })).toBeTruthy();
    });
    it("T11: given from a PAID invoice, INV-104 is never named and there is no Use on", () => {
      mockAutoApplyOn = true;
      const PAID = { id: "inv-1", invoiceNumber: "INV-104", orderId: "order-1", status: "PAID" };
      seedInvoice([invLine()], [OLD, PAID]);
      saveAmount(pass({ applications: [app("INV-090", 40, "inv-0")], remaining: 10 }), {
        invoice: { ...PAID },
      });
      expect(screen.getByText("CN-0009 was used on INV-090, $40.00.")).toBeTruthy();
      expect(screen.getByText("$10.00 is still on Acme's account.")).toBeTruthy();
      expect(document.body.textContent).not.toMatch(/INV-104/);
      expect(screen.queryByRole("link", { name: /^use on/i })).toBeNull();
    });
    it("n-2: unpaid invoices exist but all are held: the credit stays, with why, and no 'no unpaid invoices'", () => {
      mockAutoApplyOn = true;
      seedInvoice([invLine()], [OLD, NEWER]);
      saveAmount(pass({ remaining: 50 }), {
        invoice: { id: "inv-1", invoiceNumber: "INV-104", orderId: "order-1", status: "SENT" },
      });
      expect(screen.getByText("CN-0009 is on Acme's account.")).toBeTruthy();
      expect(screen.getByText(/can't take a credit right now/)).toBeTruthy();
      expect(document.body.textContent).not.toMatch(/no unpaid invoices/i);
      expect(screen.queryByRole("link", { name: /^use on/i })).toBeNull();
      expect(screen.getByRole("link", { name: "View credit memo" })).toBeTruthy();
    });
    it("failed:true falls back to the R-1615 words (the credit is saved, nothing claimed)", () => {
      mockAutoApplyOn = true;
      seedInvoice([invLine()], [OLD, NEWER]);
      saveAmount(pass({ failed: true }), {
        invoice: { id: "inv-1", invoiceNumber: "INV-104", orderId: "order-1", status: "SENT" },
      });
      expect(
        screen.getByText("CN-0009 is on Acme's account. It isn't used on INV-104 yet."),
      ).toBeTruthy();
      expect(screen.queryByText(/was used on/)).toBeNull();
      expect(screen.getByRole("link", { name: "Use on INV-104" })).toBeTruthy();
    });
    it("setting OFF (no autoApplyResult): unchanged, the form finishes as before", () => {
      seedInvoice([invLine()], [OLD]);
      const { onSuccess } = saveAmount(undefined);
      expect(onSuccess).toHaveBeenCalledWith("cn-9");
    });
  });

  describe("after a products save (R-1652, R-1655)", () => {
    const record = (autoApplyResult?: unknown) => ({
      id: "ret-1",
      orderId: "order-carry",
      customerId: "cust-1",
      creditNoteId: "cn-1",
      autoApplyResult,
    });
    async function saveProducts(result?: unknown, amount = 40) {
      mockSavedMemo = { id: "cn-1", creditNoteNumber: "CN-0001", amount, amountUsed: amount };
      seedInvoice([invLine()], [NEWER]);
      renderForm({
        invoice: { id: "inv-1", invoiceNumber: "INV-104", orderId: "order-1", status: "SENT" },
      });
      wait(DEBOUNCE);
      await addProduct();
      fireEvent.click(giveButton());
      act(() => mockCreateMutate.mock.calls[0][1].onSuccess(record(result)));
    }
    it("settle's share is amount - remaining - applications, named by the invoice the clerk chose (T12)", async () => {
      await saveProducts(pass({ applications: [app("INV-090", 10)] }));
      expect(
        screen.getByText("CN-0001 was used on INV-104, $30.00, and INV-090, $10.00."),
      ).toBeTruthy();
      expect(screen.queryByText(/came off invoices/)).toBeNull();
    });
    it("a held note reads as kept for the open order (T13)", async () => {
      await saveProducts(pass({ held: true, remaining: 40 }));
      expect(
        screen.getByText("CN-0001 is kept for Acme's open order and will be used on its invoice."),
      ).toBeTruthy();
    });
    it("failed:true keeps the old words", async () => {
      await saveProducts(pass({ failed: true }));
      expect(screen.getByText(/\$40\.00 came off invoices\./)).toBeTruthy();
    });
    it("no autoApplyResult (setting OFF): the old words", async () => {
      await saveProducts(undefined);
      expect(screen.getByText(/\$40\.00 came off invoices\./)).toBeTruthy();
    });
  });
});

// R-1619 ride-along (pc-6 M21): a manual mode click ends the "landed on amount" mark.
describe("M21: a manual 'Just an amount' click clears the auto-amount mark", () => {
  const landOnAmount = () => {
    seedInvoice([invLine()], [INV104, INV105]);
    const withOrder = nextQuote;
    nextQuote = (dto) =>
      dto.sourceOrderId
        ? withOrder(dto)
        : memoQuote({ carryingOrderId: null, noProductsReason: "NO_SALES", chunks: [] });
    renderForm();
    wait(DEBOUNCE);
    expect(mode("Just an amount", true)).toBeTruthy(); // the landing
  };

  it("after the no-products landing, clicking Just an amount, then picking an invoice stays on Just an amount", () => {
    landOnAmount();
    fireEvent.click(mode("Just an amount")); // the clerk's own choice
    fireEvent.change(forInvoice(), { target: { value: "inv-1" } });
    wait(DEBOUNCE);
    expect(mode("Just an amount", true)).toBeTruthy(); // a landing would have gone back to Products
  });

  it("(guard) the landing alone, then an invoice pick, returns to Products", () => {
    landOnAmount();
    fireEvent.change(forInvoice(), { target: { value: "inv-1" } });
    wait(DEBOUNCE);
    expect(mode("Products", true)).toBeTruthy();
  });
});

// ─── pc-6 NITs (#5061 R-1623) ─────────────────────────────────────────────────────────────────────────────────
describe("pc-6 NITs: which invoice the amount pane loads, and the stale-quote gate", () => {
  const openFromA = () =>
    renderForm({ invoice: { id: "inv-1", invoiceNumber: "INV-104", orderId: "order-1" } });

  it("the amount pane loads the invoice the form holds: its lines are offered, and gone when another is picked", () => {
    seedInvoice([invLine()], [INV104, INV105]);
    openFromA();
    wait(DEBOUNCE);
    fireEvent.click(mode("Just an amount"));
    expect(screen.getByText("Credit specific lines")).toBeTruthy(); // inv-1's items
    fireEvent.change(forInvoice(), { target: { value: "inv-2" } });
    expect(screen.queryByText("Credit specific lines")).toBeNull(); // no detail is served for inv-2
  });

  it("a hint from the last quote is not shown under another invoice before its own quote returns", () => {
    seedInvoice([invLine()], [INV104, INV105]);
    openFromA();
    wait(DEBOUNCE);
    expect(screen.getByTestId("invoice-line-ii-1")).toBeTruthy();
    fireEvent.change(forInvoice(), { target: { value: "inv-2" } }); // no debounce elapsed: that quote is still due
    expect(screen.queryAllByTestId(/^invoice-line-/)).toHaveLength(0);
    wait(DEBOUNCE);
    expect(screen.getByTestId("invoice-line-ii-1")).toBeTruthy(); // its own quote, now current
  });
});

// ─── pc-6 R-1623 at 23e88 (LOW + NITs) ─────────────────────────────────────────────────────────────────────────
describe("pc-6 LOW/NITs on R-1614", () => {
  const openFromA = (extra: Record<string, unknown> = {}) =>
    renderForm({
      invoice: { id: "inv-1", invoiceNumber: "INV-104", orderId: "order-1", ...extra },
    });

  it("LOW: a user without Orders access makes no quote call at all (the hidden section is not mounted)", () => {
    mockDenied = ["ORDERS"];
    seedInvoice([invLine()]);
    openFromA();
    wait(DEBOUNCE);
    wait(DEBOUNCE);
    expect(mockQuoteMutate).not.toHaveBeenCalled();
    expect(mode("Just an amount", true)).toBeTruthy();
  });

  it("NIT: a manual 'Just an amount' shows no invoice-line hint (ruling item 4)", () => {
    seedInvoice([invLine()]);
    openFromA();
    wait(DEBOUNCE);
    expect(screen.getByTestId("invoice-line-ii-1")).toBeTruthy();
    fireEvent.click(mode("Just an amount"));
    expect(screen.queryAllByTestId(/^invoice-line-/)).toHaveLength(0);
    fireEvent.click(mode("Products"));
    wait(DEBOUNCE);
    expect(screen.getByTestId("invoice-line-ii-1")).toBeTruthy(); // and it is back with Products
  });

  it("NIT: the product section is hidden (not unmounted) in amount mode and visible in Products", () => {
    seedInvoice([invLine()]);
    openFromA();
    wait(DEBOUNCE);
    const search = () => screen.getByLabelText(/add another product/i);
    expect(search().closest("[hidden]")).toBeNull();
    fireEvent.click(mode("Just an amount"));
    expect(search().closest("[hidden]")).not.toBeNull();
    fireEvent.click(mode("Products"));
    expect(search().closest("[hidden]")).toBeNull();
  });

  it("NIT: the opened invoice is offered only when it takes credit", () => {
    seedInvoice([invLine()], [INV105]);
    openFromA({ status: "VOID" });
    wait(DEBOUNCE);
    expect(Array.from(forInvoice().options).map((o) => o.textContent)).not.toContain("INV-104");
  });

  it("NIT: an opened invoice whose status takes credit is offered, once, first", () => {
    seedInvoice([invLine()], [INV104, INV105]);
    openFromA({ status: "PAID" }); // fully paid still takes credit
    wait(DEBOUNCE);
    const names = Array.from(forInvoice().options).map((o) => o.textContent);
    expect(names.filter((n) => n === "INV-104")).toHaveLength(1);
    expect(names[1]).toBe("INV-104");
  });

  it("NIT: an invoice opened with no customer given is not offered to whoever gets picked", () => {
    seedInvoice([invLine()], [INV105]);
    mockCustomerList = [{ id: "cust-1", businessName: "Acme" }];
    renderForm({
      customer: undefined,
      invoice: { id: "inv-1", invoiceNumber: "INV-104", orderId: "order-1" },
    });
    fireEvent.change(screen.getByPlaceholderText(/search by business name/i), {
      target: { value: "Acm" },
    });
    wait(300);
    fireEvent.click(screen.getByRole("button", { name: "Acme" }));
    wait(DEBOUNCE);
    expect(Array.from(forInvoice().options).map((o) => o.textContent)).not.toContain("INV-104");
    expect(forInvoice().value).toBe("");
  });
});

describe("W-1722 PR B: an opening amount, reason and one idempotency key", () => {
  const amountInput = () => screen.getByPlaceholderText("0.00") as HTMLInputElement;
  const whyBox = () => screen.getByPlaceholderText("Reason for credit…") as HTMLTextAreaElement;

  it("with no opening props it still starts on Products with an empty amount (unchanged)", () => {
    renderForm();
    expect(mode("Products", true)).toBeTruthy();
    fireEvent.click(mode("Just an amount"));
    expect(amountInput().value).toBe("");
    expect(whyBox().value).toBe("");
  });

  it("an opening amount lands on Just an amount holding the server's figure untouched, both editable", () => {
    renderForm({ initialAmount: 12.345, initialReason: "Cut: Acme widget x2" });
    expect(mode("Just an amount", true)).toBeTruthy();
    expect(amountInput().value).toBe("12.345");
    expect(whyBox().value).toBe("Cut: Acme widget x2");
    fireEvent.change(amountInput(), { target: { value: "5" } });
    expect(amountInput().value).toBe("5");
  });

  it("the idempotency key rides on the create call, and its absence adds nothing", () => {
    renderForm({ initialAmount: 12.345, initialReason: "Why", idempotencyKey: "key-1" });
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    fireEvent.click(screen.getByRole("button", { name: "Give credit" }));
    expect(mockCnMutate.mock.calls[0][0]).toEqual(
      expect.objectContaining({ amount: 12.345, idempotencyKey: "key-1" }),
    );
  });

  it("without a key the create call carries no idempotencyKey field", () => {
    renderForm({ initialAmount: 3, initialReason: "Why" });
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    fireEvent.click(screen.getByRole("button", { name: "Give credit" }));
    expect(mockCnMutate.mock.calls[0][0]).not.toHaveProperty("idempotencyKey", expect.anything());
  });
});
