import * as React from "react";
import userEvent from "@testing-library/user-event";
import { PAYMENTS_CHANGED } from "@routeflow/types";
import { act, fireEvent, renderWithProviders, screen, waitFor, within } from "@/test-utils/render";
import { PRICE_RIGHTS_COPY } from "@/lib/price-rights-copy";
import EditInvoicePage from "./page";

/** W-2583: the edit page of a SENT sale invoice (server says so: order-linked and editAction EDIT). */
let mockInvoice: Record<string, unknown>;
let mockFresh: Record<string, unknown> | undefined;
/** The re-read after a failed save: the page then renders what it read. */
const mockRefetch = jest.fn();
let mockError = false;
const updateMutate = jest.fn();
const previewMutate = jest.fn();
const toast = jest.fn();
const push = jest.fn();
let mockPriceAllowed = true;
let mockLimited = false;
const createdProduct = { id: "p-new", name: "New soda", pricePerUnit: 3, unitsPerBox: null };

jest.mock("@/lib/api/my-permissions", () => ({
  ...jest.requireActual("@/lib/api/my-permissions"),
  usePriceEditAllowed: () => mockPriceAllowed,
}));
jest.mock("@/lib/staff-access", () => ({
  ...jest.requireActual("@/lib/staff-access"),
  useStaffAccess: () => ({ limited: mockLimited, pricesOpen: mockLimited }),
}));
jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "inv-1" }),
  useRouter: () => ({ push, replace: jest.fn(), back: jest.fn() }),
}));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast }),
}));
jest.mock("@/lib/api/invoices", () => ({
  useInvoice: () => ({
    data: mockInvoice,
    isLoading: false,
    isError: mockError,
    refetch: () => mockRefetch(),
  }),
  useUpdateInvoice: () => ({ mutate: updateMutate, mutateAsync: jest.fn(), isPending: false }),
  useVoidSale: () => ({ mutateAsync: jest.fn(), isPending: false }),
}));
jest.mock("@/lib/api/invoice-issued-edit", () => ({
  useInvoiceEditPreview: () => ({ mutate: previewMutate, isPending: false }),
}));
jest.mock("@/lib/api/customers", () => ({
  useCustomers: () => ({ data: undefined }),
  useCustomer: () => ({ data: undefined, isLoading: false }),
  useCustomerPrices: () => ({ data: undefined, isLoading: false }),
}));
jest.mock("@/lib/api/products", () => ({
  useProductsByIds: () => ({ data: [] }),
  useProducts: () => ({
    data: {
      data: [
        { id: "p-box", name: "Cola box", pricePerUnit: 24, unitsPerBox: 12 },
        { id: "p-mint", name: "Mint", pricePerUnit: 3 },
      ],
    },
  }),
}));
jest.mock("@/lib/api-client", () => ({ apiClient: { get: jest.fn(), post: jest.fn() } }));
jest.mock("@/components/InlineCreateProductModal", () => ({
  InlineCreateProductModal: ({
    isOpen,
    onCreated,
  }: {
    isOpen: boolean;
    onCreated: (p: unknown) => void;
  }) =>
    isOpen ? <button onClick={() => onCreated(createdProduct)}>Save new product</button> : null,
}));
jest.mock("@/components/BarcodeScannerButton", () => ({ BarcodeScannerButton: () => null }));
jest.mock("../../../credit-notes/_components/CreditMemoForm", () => ({
  useCreditMemoModes: () => ({ products: true, amount: true }),
  CreditMemoForm: ({ open, invoice }: { open: boolean; invoice: { invoiceNumber: string } }) =>
    open ? <div role="dialog" aria-label={`New credit memo for ${invoice.invoiceNumber}`} /> : null,
}));

const caseLine = {
  id: "li-1",
  orderItemId: "oi-1",
  productId: "p-oj",
  description: "Orange juice",
  qty: 48,
  boxes: 2,
  pieces: 0,
  unitsPerBox: 24,
  unitLabel: "Case",
  unitPrice: 20,
  taxRate: 0,
  discount: 0,
};
const invoice = (extra: Record<string, unknown> = {}) => ({
  id: "inv-1",
  invoiceNumber: "INV-x",
  customerId: "c1",
  customer: { id: "c1", businessName: "Acme" },
  orderId: "o1",
  status: "SENT",
  issueDate: "2026-09-20T00:00:00.000Z",
  updatedAt: "2026-12-01T10:00:00.000Z",
  discount: 0,
  shippingFee: 0,
  issuedEditOn: true,
  editAction: "EDIT",
  items: [caseLine],
  payments: [],
  ...extra,
});

const ORDER_HREF = "/orders/o1?edit=invoice&invoice=INV-x";
const orderLink = () => screen.queryByRole("link", { name: "Edit on order" });

const review = async () => {
  await userEvent.setup().click(screen.getByRole("button", { name: /save changes/i }));
  return previewMutate.mock.calls.at(-1)![0];
};

beforeEach(() => {
  [updateMutate, previewMutate, toast, push].forEach((m) => m.mockReset());
  mockInvoice = invoice();
  mockFresh = undefined;
  mockError = false;
  mockPriceAllowed = true;
  mockLimited = false;
  mockRefetch.mockReset().mockImplementation(async () => {
    if (mockFresh) mockInvoice = mockFresh;
    return { data: mockInvoice, isError: false };
  });
});

describe("W-2583 sent sale edit", () => {
  it("Case line opens and sends its unit name and count", async () => {
    renderWithProviders(<EditInvoicePage />);
    expect(screen.getByLabelText("Qty")).toHaveValue("2");
    expect(screen.getByText("Cases")).toBeInTheDocument();
    const dto = await review();
    expect(dto.items[0]).toMatchObject({ qty: 2, unitLabel: "Case", unitPrice: 20 });
    expect(dto.items[0]).not.toHaveProperty("boxes");
  });

  it("notes and a line in one request", async () => {
    renderWithProviders(<EditInvoicePage />);
    const user = userEvent.setup();
    await user.type(screen.getByPlaceholderText(/add any notes/i), "gate code 4");
    await user.clear(screen.getByLabelText("Qty"));
    await user.type(screen.getByLabelText("Qty"), "3");
    const dto = await review();
    expect(dto).toMatchObject({ notes: "gate code 4" });
    expect(dto.items[0]).toMatchObject({ qty: 3, unitLabel: "Case" });
  });

  it("the sale's fixed fields are read-only, each with a reason", () => {
    renderWithProviders(<EditInvoicePage />);
    expect(screen.getByLabelText("Tax %")).toBeDisabled();
    expect(screen.queryByText(/is fixed once/i)).toBeNull();
    expect(screen.getByText("Tax stays as billed on a sent sale.")).toBeInTheDocument();
  });

  it("W-3150: the discount and the shipping are open, and go to the check as typed", async () => {
    renderWithProviders(<EditInvoicePage />);
    fireEvent.change(screen.getByLabelText(/invoice discount/i), { target: { value: "10" } });
    fireEvent.change(screen.getByLabelText(/shipping fee/i), { target: { value: "7.5" } });
    expect(await review()).toMatchObject({ discount: 10, shippingFee: 7.5 });
  });

  it("W-3148: the invoice date is open, and a due date counted by the term follows it", async () => {
    mockInvoice = invoice({ paymentTermsLabel: "Net 15", dueDate: "2026-10-05T00:00:00.000Z" });
    renderWithProviders(<EditInvoicePage />);
    const issue = screen.getByLabelText("Issue date");
    expect(issue).toBeEnabled();
    fireEvent.change(issue, { target: { value: "2026-09-10" } });
    fireEvent.change(issue, { target: { value: "" } }); // half typed: the due date is left alone
    fireEvent.change(issue, { target: { value: "2026-09-15" } });
    expect(screen.getByLabelText("Due date")).toHaveValue("2026-09-30");
    expect(await review()).toMatchObject({ issueDate: "2026-09-15", dueDate: "2026-09-30" });
  });

  it("W-3148: a due date typed by hand stays when the invoice date moves", () => {
    mockInvoice = invoice({ paymentTermsLabel: "Net 15", dueDate: "2026-10-31T00:00:00.000Z" });
    renderWithProviders(<EditInvoicePage />);
    fireEvent.change(screen.getByLabelText("Issue date"), { target: { value: "2026-09-10" } });
    expect(screen.getByLabelText("Due date")).toHaveValue("2026-10-31");
  });

  it("W-3148: a term picked first counts from a date changed after it; both fields are 44 px on a phone", async () => {
    mockInvoice = invoice({ paymentTermsLabel: "Net 15", dueDate: "2026-10-05T00:00:00.000Z" });
    renderWithProviders(<EditInvoicePage />);
    const terms = screen.getByDisplayValue("Net 15");
    fireEvent.change(terms, { target: { value: "Net 30" } });
    fireEvent.change(screen.getByLabelText("Issue date"), { target: { value: "2026-09-10" } });
    expect(screen.getByLabelText("Due date")).toHaveValue("2026-10-10");
    expect(terms).toHaveClass("h-11");
    expect(screen.getByLabelText("Due date")).toHaveClass("h-11");
  });

  it("W-3148: an emptied invoice date gets focus and says why on Save", async () => {
    renderWithProviders(<EditInvoicePage />);
    fireEvent.change(screen.getByLabelText("Issue date"), { target: { value: "" } });
    await userEvent.setup().click(screen.getByRole("button", { name: /save changes/i }));
    expect(screen.getByRole("alert")).toHaveTextContent("Issue date is required.");
    expect(screen.getByLabelText("Issue date")).toHaveFocus();
  });

  it("boxed product adds 1 box", async () => {
    renderWithProviders(<EditInvoicePage />);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: /add line item/i }));
    const inputs = screen.getAllByPlaceholderText(/search for a product/i);
    await user.type(inputs.at(-1)!, "Cola");
    await user.click(await screen.findByRole("button", { name: /cola box/i }));
    const dto = await review();
    expect(dto.items[1]).toMatchObject({ productId: "p-box", qty: 12, boxes: 1, pieces: 0 });
  });

  it("last line removed shows the credit memo message", async () => {
    renderWithProviders(<EditInvoicePage />);
    await userEvent.setup().click(screen.getByRole("button", { name: "Remove line" }));
    expect(
      screen.getByText("Everything came back? Give a credit memo instead."),
    ).toBeInTheDocument();
    expect(screen.queryByText("Add at least one line item.")).toBeNull();
    expect(orderLink()).toHaveAttribute("href", ORDER_HREF);
  });

  const refusedBoth = (cut: object) => ({
    route: "through_order",
    stockEffect: [],
    resyncs: {},
    totalBefore: 40,
    paid: 0,
    excess: 0,
    creditedBefore: 0,
    wouldRefuse: null,
    statusBefore: "SENT",
    taxBefore: 0,
    stockOwner: "order",
    orderId: "o1",
    saleEdit: { shippedCuts: [], byAnswer: { KEPT: cut, CAME_BACK: cut } },
  });

  it("W-3773: the last line of a delivered sale: no way to the order, which refuses it too", async () => {
    mockInvoice = invoice({ order: { status: "DELIVERED" } });
    renderWithProviders(<EditInvoicePage />);
    await userEvent.setup().click(screen.getByRole("button", { name: "Remove line" }));
    expect(orderLink()).toBeNull();
  });

  it.each<[string, Record<string, unknown>]>([
    ["one of a split order's invoices", { invoiceGroupId: "g1" }],
    ["part paid", { payments: [{ id: "pay1", amount: 10, status: "PAID" }] }],
    ["a check on file", { payments: [{ id: "pay1", amount: 10, status: "PENDING" }] }],
  ])("W-3773: %s: no way to an order that refuses it, last line or review", async (_n, more) => {
    mockInvoice = invoice(more);
    const cut = { route: "through_order", retryable: false, stock: [], wouldRefuse: "ORDER_EDIT_EMPTIES_INVOICE" }; // prettier-ignore
    previewMutate.mockImplementation((_d, o) => o.onSuccess(refusedBoth(cut)));
    renderWithProviders(<EditInvoicePage />);
    const user = userEvent.setup();
    await user.clear(screen.getByLabelText("Qty"));
    await user.type(screen.getByLabelText("Qty"), "3");
    await user.click(screen.getByRole("button", { name: /save changes/i }));
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(orderLink()).toBeNull();
    await user.click(screen.getByRole("button", { name: "Back to editing" }));
    await user.click(screen.getByRole("button", { name: "Remove line" }));
    expect(screen.getByText(/Everything came back\?/)).toBeInTheDocument();
    expect(orderLink()).toBeNull();
  });

  it.each<[string, Record<string, unknown>, string | null]>([
    ["ZERO_TOTAL", { wouldRefuse: "INVOICE_EDIT_REFUSED", reason: "ZERO_TOTAL" }, ORDER_HREF],
    ["ORDER_EDIT_EMPTIES_INVOICE", { wouldRefuse: "ORDER_EDIT_EMPTIES_INVOICE" }, ORDER_HREF],
    ["LINE_ALREADY_DELIVERED", { wouldRefuse: "LINE_ALREADY_DELIVERED" }, null],
  ])(
    "W-3773: refused with %s: the way to the order, what was typed stays",
    async (_c, no, href) => {
      const cut = { route: "through_order", retryable: false, stock: [], ...no };
      previewMutate.mockImplementation((_d, o) => o.onSuccess(refusedBoth(cut)));
      renderWithProviders(<EditInvoicePage />);
      const user = userEvent.setup();
      await user.clear(screen.getByLabelText("Qty"));
      await user.type(screen.getByLabelText("Qty"), "3");
      await user.type(screen.getByPlaceholderText(/add any notes/i), "gate code 4");
      await user.click(screen.getByRole("button", { name: /save changes/i }));
      expect(await screen.findByRole("alert")).toBeInTheDocument();
      expect(orderLink()?.getAttribute("href") ?? null).toBe(href);
      await user.click(screen.getByRole("button", { name: "Back to editing" }));
      expect(screen.getByLabelText("Qty")).toHaveValue("3");
      expect(screen.getByPlaceholderText(/add any notes/i)).toHaveValue("gate code 4");
      expect(updateMutate).not.toHaveBeenCalled();
    },
  );

  it("W-3773: a price typed without the right (PRICE_EDIT_NOT_PERMITTED) says so in the shared words, and the price stays typed", async () => {
    const cut = { route: "through_order", retryable: false, stock: [], wouldRefuse: "PRICE_EDIT_NOT_PERMITTED" }; // prettier-ignore
    previewMutate.mockImplementation((_d, o) => o.onSuccess(refusedBoth(cut)));
    renderWithProviders(<EditInvoicePage />);
    const user = userEvent.setup();
    await user.clear(screen.getByLabelText("Unit price"));
    await user.type(screen.getByLabelText("Unit price"), "18");
    await user.click(screen.getByRole("button", { name: /save changes/i }));
    expect(await screen.findByRole("alert")).toHaveTextContent(PRICE_RIGHTS_COPY);
    expect(screen.queryByText(/change less/)).toBeNull();
    await user.click(screen.getByRole("button", { name: "Back to editing" }));
    expect(screen.getByLabelText("Unit price")).toHaveValue("18.00");
    expect(updateMutate).not.toHaveBeenCalled();
  });
});

describe("W-2583 what a sent sale's save sends", () => {
  const dated = { dueDate: "2026-10-20T00:00:00.000Z", paymentTermsLabel: "Net 30" };
  const emptyDueDate = async () => {
    renderWithProviders(<EditInvoicePage />);
    fireEvent.change(screen.getByLabelText("Due date"), { target: { value: "" } });
  };

  it("an emptied due date is sent as null, with its terms label cleared", async () => {
    mockInvoice = invoice(dated);
    previewMutate.mockImplementation((_d, o) =>
      o.onSuccess({
        route: "in_place",
        stockEffect: [],
        resyncs: {},
        totalBefore: 40,
        totalAfter: 40,
        paid: 0,
        balanceAfter: 40,
        excess: 0,
        statusBefore: "SENT",
        statusAfter: "SENT",
        taxBefore: 0,
        taxAfter: 0,
        taxDifference: 0,
      }),
    );
    await emptyDueDate();
    await review();
    await userEvent.setup().click(screen.getByRole("button", { name: /save changes/i }));
    expect(updateMutate.mock.calls[0][0]).toMatchObject({ dueDate: null });
    expect(updateMutate.mock.calls[0][0].paymentTermsLabel).toBeUndefined();
  });

  it("emptying the date also empties the terms picker, and no terms label is sent", async () => {
    mockInvoice = invoice(dated);
    await emptyDueDate();
    expect(screen.getByRole("option", { name: "Select terms…" })).toHaveProperty("selected", true);
    const dto = await review();
    expect(dto.dueDate).toBeNull();
    expect(dto.paymentTermsLabel).toBeUndefined();
  });

  it("a returned-check fee line keeps its stored tax rate through an unrelated edit", async () => {
    const fee = {
      id: "li-fee",
      productId: null,
      systemKind: "NSF_FEE",
      description: "Returned check fee",
      qty: 1,
      unitPrice: 25,
      taxRate: "0.08",
    };
    mockInvoice = invoice({ items: [caseLine, fee] });
    renderWithProviders(<EditInvoicePage />);
    await userEvent.setup().type(screen.getByPlaceholderText(/add any notes/i), "called");
    expect((await review()).items[1]).toMatchObject({ id: "li-fee", taxRate: 0.08 });
  });

  it("a draft leaves an emptied date out, as before", async () => {
    mockInvoice = invoice({
      ...dated,
      status: "DRAFT",
      orderId: null,
      items: [{ ...caseLine, unitLabel: null }],
    });
    await emptyDueDate();
    await userEvent.setup().click(screen.getByRole("button", { name: /save changes/i }));
    expect(updateMutate.mock.calls[0][0].dueDate).toBeUndefined();
  });

  it("a stored line note goes back unchanged when another line is edited", async () => {
    mockInvoice = invoice({
      items: [
        { ...caseLine, notes: "leave at the back door" },
        {
          id: "li-2",
          orderItemId: "oi-2",
          productId: "p-2",
          description: "Gum",
          qty: 4,
          unitPrice: 1,
        },
      ],
    });
    renderWithProviders(<EditInvoicePage />);
    const user = userEvent.setup();
    await user.clear(screen.getAllByLabelText("Qty")[1]!);
    await user.type(screen.getAllByLabelText("Qty")[1]!, "6");
    expect((await review()).items[0]).toMatchObject({
      id: "li-1",
      notes: "leave at the back door",
    });
  });
});

const preview = {
  route: "in_place",
  stockEffect: [],
  resyncs: {},
  totalBefore: 40,
  totalAfter: 60,
  paid: 0,
  balanceAfter: 60,
  excess: 0,
  statusBefore: "SENT",
  statusAfter: "SENT",
  taxBefore: 0,
  taxAfter: 0,
  taxDifference: 0,
};

describe("W-2583 a refused save reads the invoice again first", () => {
  /** Type 3 Cases, review, then press Save against a server that answers 409 stale while holding `fresh`. */
  const stale = () => ({ response: { status: 409, data: { code: "INVOICE_STALE" } } });
  const saveAgainst = async (fresh: Record<string, unknown>, error: unknown = stale()) => {
    previewMutate.mockImplementation((_d, o) => o.onSuccess(preview));
    updateMutate.mockImplementation((_d, o) => o.onError(error));
    renderWithProviders(<EditInvoicePage />);
    const user = userEvent.setup();
    await user.clear(screen.getByLabelText("Qty"));
    await user.type(screen.getByLabelText("Qty"), "3");
    await review();
    mockFresh = invoice({ updatedAt: "2026-12-02T00:00:00.000Z", ...fresh });
    await user.click(screen.getByRole("button", { name: /save changes/i }));
  };
  const reviewedAgain = async () => {
    await waitFor(() => expect(previewMutate).toHaveBeenCalledTimes(2));
    expect(updateMutate).toHaveBeenCalledTimes(1); // never saves by itself
    return previewMutate.mock.calls[1][0];
  };

  it("a payment landed: keeps the typing, names the amount and reviews again", async () => {
    await saveAgainst({
      status: "PARTIAL",
      payments: [{ id: "pay-1", amount: 50, status: "PAID" }],
    });
    expect(await reviewedAgain()).toMatchObject({
      expectedUpdatedAt: "2026-12-02T00:00:00.000Z",
      items: [{ qty: 3 }],
    });
    expect(
      screen.getByText(
        "Nothing was saved yet. A payment of $50.00 came in. Your changes are kept. Check them and save again.",
      ),
    ).toBeInTheDocument();
    expect(toast).not.toHaveBeenCalled();
  });

  const UNKNOWN =
    "We couldn't tell if this was saved. Check your connection, then press Save changes again. It won't save twice.";
  const lost = () => new Error("Network Error");

  it("no answer and the re-read fails: keeps the form, says so, and cannot save twice", async () => {
    // A server that judges the token, as the sale save does.
    let stored = invoice({ items: [caseLine] });
    previewMutate.mockImplementation((_d, o) => o.onSuccess(preview));
    updateMutate.mockImplementation((dto, o) => {
      if (dto.expectedUpdatedAt !== stored.updatedAt)
        return o.onError({ response: { status: 409, data: { code: "INVOICE_STALE" } } });
      stored = invoice({
        updatedAt: "2026-12-02T00:00:00.000Z",
        items: [{ ...caseLine, qty: 72, boxes: 3 }],
      });
      return o.onError(lost()); // saved, answer lost
    });
    mockRefetch.mockResolvedValueOnce({ data: mockInvoice, isError: true });
    renderWithProviders(<EditInvoicePage />);
    const user = userEvent.setup();
    await user.clear(screen.getByLabelText("Qty"));
    await user.type(screen.getByLabelText("Qty"), "3");
    await review();
    await user.click(screen.getByRole("button", { name: /save changes/i }));
    expect(await screen.findByText(UNKNOWN)).toBeInTheDocument();
    expect(screen.queryByText("Invoice not found.")).toBeNull();
    mockRefetch.mockImplementation(async () => ({ data: stored, isError: false }));
    await user.click(screen.getByRole("button", { name: /save changes/i }));
    await waitFor(() => expect(toast.mock.calls.map((c) => c[0].title)).toEqual(["Saved"]));
    // the retry carried the OLD token, so the server wrote nothing the second time
    expect(updateMutate.mock.calls[1][0].expectedUpdatedAt).toBe("2026-12-01T10:00:00.000Z");
  });

  it("a failed re-read never replaces the form", async () => {
    mockError = true;
    renderWithProviders(<EditInvoicePage />);
    expect(screen.queryByText("Invoice not found.")).toBeNull();
    expect(screen.getByLabelText("Qty")).toBeInTheDocument();
  });

  it("holds both buttons while checking, and gives up after 10 seconds", async () => {
    previewMutate.mockImplementation((_d, o) => o.onSuccess(preview));
    updateMutate.mockImplementation((_d, o) => o.onError(lost()));
    mockRefetch.mockImplementation(() => new Promise(() => {}));
    renderWithProviders(<EditInvoicePage />);
    await review();
    jest.useFakeTimers();
    try {
      fireEvent.click(screen.getByRole("button", { name: /save changes/i }));
      expect(
        screen.getByText("Checking if your changes were saved. Keep this page open."),
      ).toBeInTheDocument();
      expect(screen.getByRole("button", { name: /save changes/i })).toBeDisabled();
      expect(screen.getByRole("button", { name: "Back to editing" })).toBeDisabled();
      await act(async () => {
        await jest.advanceTimersByTimeAsync(10_000);
      });
      expect(screen.getByText(UNKNOWN)).toBeInTheDocument();
      expect(screen.getByRole("button", { name: /save changes/i })).toBeEnabled();
    } finally {
      jest.useRealTimers();
    }
  });

  it("a refused Review reads again once, then shows the stale notice", async () => {
    previewMutate.mockImplementation((_d, o) =>
      o.onError({ response: { status: 409, data: { code: "INVOICE_STALE" } } }),
    );
    mockFresh = invoice({ updatedAt: "2026-12-02T00:00:00.000Z" });
    renderWithProviders(<EditInvoicePage />);
    await review();
    expect(await screen.findByTestId("invoice-stale-notice")).toBeInTheDocument();
    expect(previewMutate).toHaveBeenCalledTimes(2);
    expect(mockRefetch).toHaveBeenCalledTimes(1);
  });

  it("back to draft: keeps the typing and saves nothing by itself", async () => {
    const plain = { ...caseLine, unitLabel: null, boxes: null, unitsPerBox: null };
    mockInvoice = invoice({ items: [plain] });
    await saveAgainst({ status: "DRAFT", items: [plain] });
    expect(
      await screen.findByText(
        "This invoice went back to draft while you were editing. Check it, then save.",
      ),
    ).toBeInTheDocument();
    expect(updateMutate).toHaveBeenCalledTimes(1);
    expect(previewMutate).toHaveBeenCalledTimes(1);
    expect(screen.getByLabelText("Qty")).toHaveValue("3.000");
  });

  it("no longer editable: says the changes were not saved", async () => {
    await saveAgainst({ status: "VOID", editAction: "NONE" });
    expect(
      await screen.findByText(
        "This invoice can't be changed any more. Your changes were not saved.",
      ),
    ).toBeInTheDocument();
    expect(previewMutate).toHaveBeenCalledTimes(1);
  });

  it("Saved: the stored invoice already holds what was sent", async () => {
    await saveAgainst({ items: [{ ...caseLine, qty: 72, boxes: 3 }] }, lost());
    await waitFor(() => expect(toast).toHaveBeenCalled());
    expect(toast.mock.calls.map((c) => c[0].title)).toEqual(["Saved"]);
    expect(previewMutate).toHaveBeenCalledTimes(1);
    expect(updateMutate).toHaveBeenCalledTimes(1);
  });

  const landed = { items: [{ ...caseLine, qty: 72, boxes: 3 }] };

  it("after a 409 the same stored value is not called Saved: nothing of ours was written", async () => {
    await saveAgainst(landed);
    await reviewedAgain();
    expect(toast).not.toHaveBeenCalled();
    expect(
      screen.getByText(
        "Nothing was saved yet. Orange juice already has this change. Check the new total, then save again.",
      ),
    ).toBeInTheDocument();
  });

  it.each([502, 503, 504])(
    "no answer (%i) and nothing changed: says it could not tell",
    async (status) => {
      previewMutate.mockImplementation((_d, o) => o.onSuccess(preview));
      updateMutate.mockImplementation((_d, o) => o.onError({ response: { status, data: {} } }));
      renderWithProviders(<EditInvoicePage />);
      await review();
      await userEvent.setup().click(screen.getByRole("button", { name: /save changes/i }));
      expect(await screen.findByText(UNKNOWN)).toBeInTheDocument();
      expect(toast).not.toHaveBeenCalled();
    },
  );

  it("only the version moved: says the invoice changed", async () => {
    await saveAgainst({});
    await reviewedAgain();
    expect(
      screen.getByText(
        "Nothing was saved yet. This invoice changed while you were editing. You see the newest version, with what you typed.",
      ),
    ).toBeInTheDocument();
  });

  it("the notice takes focus", async () => {
    await saveAgainst({});
    await reviewedAgain();
    expect(screen.getByText(/this invoice changed/i)).toHaveFocus();
  });

  it("keeps the typed reason on the second review", async () => {
    previewMutate.mockImplementation((_d, o) => o.onSuccess(preview));
    updateMutate.mockImplementation((_d, o) => o.onError(stale()));
    renderWithProviders(<EditInvoicePage />);
    const user = userEvent.setup();
    await review();
    await user.type(screen.getByLabelText(/why are you changing/i), "short delivery");
    mockFresh = invoice({ updatedAt: "2026-12-02T00:00:00.000Z" });
    await user.click(screen.getByRole("button", { name: /save changes/i }));
    await reviewedAgain();
    expect(screen.getByLabelText(/why are you changing/i)).toHaveValue("short delivery");
  });

  it("a good re-read clears the old stale notice", async () => {
    previewMutate.mockImplementation((_d, o) => o.onSuccess(preview));
    updateMutate.mockImplementation((_d, o) => o.onError(stale()));
    renderWithProviders(<EditInvoicePage />);
    const user = userEvent.setup();
    await review();
    mockRefetch.mockResolvedValueOnce({ data: undefined, isError: true });
    await user.click(screen.getByRole("button", { name: /save changes/i }));
    expect(screen.getByTestId("invoice-stale-notice")).toBeInTheDocument();
    mockFresh = invoice({ updatedAt: "2026-12-02T00:00:00.000Z" });
    await user.click(screen.getByRole("button", { name: /save changes/i }));
    await waitFor(() => expect(previewMutate).toHaveBeenCalledTimes(2));
    expect(screen.queryByTestId("invoice-stale-notice")).toBeNull();
  });

  it("keeps what was typed when a refused Review is read again, and says it is checking", async () => {
    previewMutate.mockImplementationOnce((_d, o) => o.onError(stale()));
    previewMutate.mockImplementation((_d, o) => o.onSuccess(preview));
    let answer: (v: unknown) => void = () => undefined;
    mockRefetch.mockImplementation(() => new Promise((done) => (answer = done)));
    renderWithProviders(<EditInvoicePage />);
    const user = userEvent.setup();
    await user.clear(screen.getByLabelText("Qty"));
    await user.type(screen.getByLabelText("Qty"), "4");
    await review();
    expect(
      screen.getByText("Checking this invoice for changes. Keep this page open."),
    ).toBeInTheDocument();
    mockInvoice = invoice({ updatedAt: "2026-12-02T00:00:00.000Z" });
    await act(async () => answer({ data: mockInvoice, isError: false }));
    await waitFor(() => expect(previewMutate).toHaveBeenCalledTimes(2));
    expect(previewMutate.mock.calls[1][0].items).toMatchObject([{ qty: 4 }]);
  });

  it("a unit-line sale back in draft says the changes were not saved", async () => {
    await saveAgainst({ status: "DRAFT" });
    expect(
      await screen.findByText(
        "This invoice went back to draft while you were editing. Your changes were not saved.",
      ),
    ).toBeInTheDocument();
  });

  const cut = {
    route: "in_place",
    wouldRefuse: null,
    retryable: false,
    statusAfter: "SENT",
    totalAfter: 20,
    subtotalAfter: 20,
    taxAfter: 0,
    taxDifference: 0,
    balanceAfter: 20,
    stock: [],
  };
  const shelfPreview = {
    ...preview,
    stockOwner: "order",
    orderId: "o1",
    saleEdit: {
      shippedCuts: [
        {
          orderItemId: "oi-1",
          description: "Orange juice",
          delivered: 48,
          qtyBefore: 2,
          qtyAfter: 1,
        },
      ],
      byAnswer: { KEPT: cut, CAME_BACK: cut },
    },
  };
  const notBack = () => screen.getByRole("radio", { name: /^not back on the shelf/i });
  /** Cut 2 Cases to 1 and review; the save is refused as stale. */
  const reviewACut = async () => {
    previewMutate.mockImplementation((_d, o) => o.onSuccess(shelfPreview));
    updateMutate.mockImplementation((_d, o) => o.onError(stale()));
    renderWithProviders(<EditInvoicePage />);
    const user = userEvent.setup({ advanceTimers: (ms) => jest.advanceTimersByTime(ms) });
    await user.clear(screen.getByLabelText("Qty"));
    await user.type(screen.getByLabelText("Qty"), "1");
    await user.click(screen.getByRole("button", { name: /save changes/i }));
    return user;
  };

  it("a shelf answer is still there six minutes later", async () => {
    jest.useFakeTimers();
    try {
      const user = await reviewACut();
      await user.click(notBack());
      await act(async () => jest.advanceTimersByTime(6 * 60_000));
      mockFresh = invoice({ updatedAt: "2026-12-02T00:00:00.000Z" });
      await user.click(screen.getByRole("button", { name: /save changes/i }));
      await waitFor(() => expect(previewMutate).toHaveBeenCalledTimes(2));
      await user.click(screen.getByRole("button", { name: /save changes/i }));
      expect(updateMutate.mock.calls[1][0].shippedLines).toEqual([
        { orderItemId: "oi-1", answer: "KEPT" },
      ]);
    } finally {
      jest.useRealTimers();
    }
  });

  it("my cut is already stored: says the shelf answer is already chosen", async () => {
    const user = await reviewACut();
    mockFresh = invoice({
      updatedAt: "2026-12-02T00:00:00.000Z",
      items: [{ ...caseLine, qty: 24, boxes: 1 }],
    });
    await user.click(screen.getByRole("button", { name: /save changes/i }));
    expect(
      await screen.findByText(
        "Nothing was saved yet. Orange juice is already lowered to 1 Case, and what went back on the shelf is already chosen.",
      ),
    ).toBeInTheDocument();
  });

  it("names a line and an invoice field that both of us changed", async () => {
    previewMutate.mockImplementation((_d, o) => o.onSuccess(preview));
    updateMutate.mockImplementation((_d, o) => o.onError(stale()));
    renderWithProviders(<EditInvoicePage />);
    const user = userEvent.setup();
    await user.clear(screen.getByLabelText("Qty"));
    await user.type(screen.getByLabelText("Qty"), "3");
    fireEvent.change(screen.getByLabelText(/due date/i), { target: { value: "2026-12-30" } });
    await review();
    mockFresh = invoice({
      updatedAt: "2026-12-02T00:00:00.000Z",
      dueDate: "2026-12-31T00:00:00.000Z",
      items: [{ ...caseLine, qty: 96, boxes: 4 }],
    });
    await user.click(screen.getByRole("button", { name: /save changes/i }));
    expect(
      await screen.findByText(
        "Nothing was saved yet. The due date and Orange juice changed while you were editing. Yours is kept. Check the new total, then save again.",
      ),
    ).toBeInTheDocument();
  });

  it("my lost save had landed and something else changed: blames nobody", async () => {
    await saveAgainst({ ...landed, notes: "their note" }, lost());
    await reviewedAgain();
    expect(
      screen.getByText(
        "Orange juice already has this change. Check the new total, then save again.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/someone|you both|their/i)).toBeNull();
  });

  it("a shipped line taken off twice says the shelf is already chosen", async () => {
    const gum = {
      id: "li-2",
      orderItemId: "oi-2",
      productId: "p-2",
      description: "Gum",
      qty: 4,
      unitPrice: 1,
    };
    mockInvoice = invoice({ items: [caseLine, gum] });
    previewMutate.mockImplementation((_d, o) => o.onSuccess(shelfPreview));
    updateMutate.mockImplementation((_d, o) => o.onError(stale()));
    renderWithProviders(<EditInvoicePage />);
    const user = userEvent.setup();
    await user.click(screen.getAllByRole("button", { name: "Remove line" })[0]!);
    await review();
    mockFresh = invoice({ updatedAt: "2026-12-02T00:00:00.000Z", items: [gum] });
    await user.click(screen.getByRole("button", { name: /save changes/i }));
    expect(
      await screen.findByText(
        "Nothing was saved yet. Orange juice is already taken off, and what went back on the shelf is already chosen.",
      ),
    ).toBeInTheDocument();
  });

  it("a line with nothing shipped, taken off twice, says it is already taken off", async () => {
    const gum = {
      id: "li-2",
      orderItemId: "oi-2",
      productId: "p-2",
      description: "Gum",
      qty: 4,
      unitPrice: 1,
    };
    mockInvoice = invoice({ items: [caseLine, gum] });
    previewMutate.mockImplementation((_d, o) => o.onSuccess(preview));
    updateMutate.mockImplementation((_d, o) => o.onError(stale()));
    renderWithProviders(<EditInvoicePage />);
    const user = userEvent.setup();
    await user.click(screen.getAllByRole("button", { name: "Remove line" })[0]!);
    await review();
    mockFresh = invoice({ updatedAt: "2026-12-02T00:00:00.000Z", items: [gum] });
    await user.click(screen.getByRole("button", { name: /save changes/i }));
    expect(
      await screen.findByText(
        "Nothing was saved yet. Orange juice is already taken off. Check the new total, then save again.",
      ),
    ).toBeInTheDocument();
  });

  it("forgets the unanswered save once the invoice has moved, so their added line stays theirs", async () => {
    previewMutate.mockImplementation((_d, o) => o.onSuccess(preview));
    updateMutate.mockImplementationOnce((_d, o) => o.onError(lost()));
    updateMutate.mockImplementation((_d, o) => o.onError(stale()));
    renderWithProviders(<EditInvoicePage />);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: /add line item/i }));
    await user.type(screen.getAllByPlaceholderText(/search for a product/i).at(-1)!, "Mint");
    await user.click(await screen.findByRole("button", { name: /^mint/i }));
    await review();
    mockFresh = invoice({ updatedAt: "2026-12-02T00:00:00.000Z", notes: "their note" });
    await user.click(screen.getByRole("button", { name: /save changes/i }));
    await waitFor(() => expect(previewMutate).toHaveBeenCalledTimes(2));
    mockFresh = invoice({
      updatedAt: "2026-12-03T00:00:00.000Z",
      notes: "their note",
      items: [
        caseLine,
        {
          id: "li-9",
          orderItemId: "oi-9",
          productId: "p-mint",
          description: "Mint",
          qty: 5,
          unitPrice: 3,
        },
      ],
    });
    await user.click(screen.getByRole("button", { name: /save changes/i }));
    await waitFor(() => expect(previewMutate).toHaveBeenCalledTimes(3));
    expect(
      previewMutate.mock.calls[2][0].items.map((i: { productId: string; qty: number }) => [
        i.productId,
        i.qty,
      ]),
    ).toEqual([
      ["p-oj", 2],
      ["p-mint", 1],
      ["p-mint", 5],
    ]);
  });

  it("holds the fields inert while it reads the invoice again", async () => {
    previewMutate.mockImplementationOnce((_d, o) => o.onError(stale()));
    previewMutate.mockImplementation((_d, o) => o.onSuccess(preview));
    let answer: (v: unknown) => void = () => undefined;
    mockRefetch.mockImplementation(() => new Promise((done) => (answer = done)));
    renderWithProviders(<EditInvoicePage />);
    await review();
    expect(screen.getByLabelText("Qty").closest("[inert]")).not.toBeNull();
    expect(screen.getByText(/checking this invoice/i).closest("[inert]")).toBeNull();
    await act(async () => answer({ data: mockInvoice, isError: false }));
    expect(screen.queryByRole("alert")?.closest("[inert]") ?? null).toBeNull();
  });

  it("someone else changed lines: typed line stays, their new line comes along", async () => {
    const theirs = { ...caseLine, id: "li-2", orderItemId: "oi-2", productId: "p-2", unitPrice: 5 };
    await saveAgainst({ items: [caseLine, theirs] });
    expect((await reviewedAgain()).items).toMatchObject([
      { id: "li-1", qty: 3, unitPrice: 20 },
      { id: "li-2", qty: 2, unitPrice: 5 },
    ]);
    expect(
      screen.getByText(
        "Nothing was saved yet. This invoice changed while you were editing. You see the newest version, with what you typed.",
      ),
    ).toBeInTheDocument();
    await userEvent.setup().click(screen.getByRole("button", { name: "Back to editing" }));
    expect(screen.queryByText(/this invoice changed/i)).toBeNull();
  });
});

describe("W-2583 last-line notice buttons open the existing flows", () => {
  const removeLast = async (extra: Record<string, unknown>) => {
    mockInvoice = invoice(extra);
    renderWithProviders(<EditInvoicePage />);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Remove line" }));
    return user;
  };

  it.each([
    ["paid", { status: "PAID", paidAmount: 40 }],
    ["part-paid", { status: "PARTIAL", paidAmount: 10 }],
  ])("Give credit memo on a %s sale", async (_n, extra) => {
    const user = await removeLast({ ...extra, voidSaleOffered: true });
    expect(screen.queryByRole("button", { name: "Void sale" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Give credit memo" }));
    expect(screen.getByRole("dialog", { name: "New credit memo for INV-x" })).toBeInTheDocument();
  });

  it("Void sale on an unpaid sale", async () => {
    const user = await removeLast({ paidAmount: 0, voidSaleOffered: true });
    await user.click(screen.getByRole("button", { name: "Void sale" }));
    expect(screen.getByRole("dialog", { name: "Void sale INV-x" })).toBeInTheDocument();
  });
});

describe("W-2583 review round: a sent sale", () => {
  const fee = {
    id: "li-fee",
    productId: null,
    systemKind: "NSF_FEE",
    description: "Returned check fee",
    qty: 1,
    unitPrice: 25,
    taxRate: 0,
  };
  const gum = {
    id: "li-2",
    orderItemId: "oi-2",
    productId: "p-2",
    description: "Gum",
    qty: 4,
    unitPrice: 1,
  };

  it("a typed line with no picked product asks to pick one, out loud and focused", async () => {
    renderWithProviders(<EditInvoicePage />);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: /add line item/i }));
    await user.type(screen.getAllByPlaceholderText("Search for a product").at(-1)!, "Handling");
    await user.click(screen.getByRole("button", { name: /save changes/i }));
    const refusal = screen.getByRole("alert");
    expect(refusal).toHaveTextContent(
      "Pick a product from the list, use “Add a charge” for a fee, or remove this line.",
    );
    expect(refusal).toHaveFocus();
  });

  it("a returned-check fee line is read-only and says why", () => {
    mockInvoice = invoice({ items: [caseLine, fee] });
    renderWithProviders(<EditInvoicePage />);
    expect(screen.getByText("The returned-check fee can't be changed here.")).toBeInTheDocument();
    expect(screen.getAllByLabelText("Qty")[1]).toBeDisabled();
    expect(screen.getAllByLabelText("Unit price")[1]).toBeDisabled();
    expect(screen.getAllByRole("button", { name: "Remove line" })[1]).toBeDisabled();
    expect(screen.queryAllByPlaceholderText("Search for a product")).toHaveLength(0);
  });

  it("removing the last goods line beside a fee still shows the notice", async () => {
    mockInvoice = invoice({ items: [caseLine, fee] });
    renderWithProviders(<EditInvoicePage />);
    await userEvent.setup().click(screen.getAllByRole("button", { name: "Remove line" })[0]!);
    expect(screen.getByRole("button", { name: "Give credit memo" })).toBeInTheDocument();
  });

  it("Create new product on a saved line sends it as a new line", async () => {
    mockInvoice = invoice({ items: [gum] });
    renderWithProviders(<EditInvoicePage />);
    const user = userEvent.setup();
    await user.type(screen.getByPlaceholderText("Search for a product"), "x");
    await user.click(await screen.findByRole("button", { name: /create new product/i }));
    await user.click(screen.getByRole("button", { name: "Save new product" }));
    const [line] = (await review()).items;
    expect(line).toMatchObject({ productId: "p-new" });
    expect(line).not.toHaveProperty("id");
  });

  it("free units are left to the order engine", async () => {
    mockInvoice = invoice({ items: [{ ...gum, qty: 12, promoFreeUnits: 2 }] });
    renderWithProviders(<EditInvoicePage />);
    const user = userEvent.setup();
    await user.clear(screen.getByLabelText("Qty"));
    await user.type(screen.getByLabelText("Qty"), "6");
    expect((await review()).items[0]).not.toHaveProperty("promoFreeUnits");
  });

  it("Void sale says it also cancels a returned-check fee", async () => {
    mockInvoice = invoice({ items: [caseLine, fee], paidAmount: 0, voidSaleOffered: true });
    renderWithProviders(<EditInvoicePage />);
    await userEvent.setup().click(screen.getAllByRole("button", { name: "Remove line" })[0]!);
    expect(
      screen.getByText(
        "Everything came back? Void this sale instead. This also cancels the returned-check fee.",
      ),
    ).toBeInTheDocument();
  });

  const free = { ...gum, qty: 12, promoFreeUnits: 2 };

  it.each([
    ["picking", /mint/i],
    ["creating", /create new product/i],
  ])("%s another product drops the old free units from the total", async (_n, choice) => {
    mockInvoice = invoice({ items: [free] });
    renderWithProviders(<EditInvoicePage />);
    const user = userEvent.setup();
    await user.type(screen.getByPlaceholderText("Search for a product"), "x");
    await user.click(await screen.findByRole("button", { name: choice }));
    const save = screen.queryByRole("button", { name: "Save new product" });
    if (save) await user.click(save);
    expect(screen.getByTestId("line-amount")).toHaveTextContent("$36.00");
  });

  it("creating a product on a locked line opens its quantity", async () => {
    mockInvoice = invoice({ items: [{ ...gum, qty: 5, boxes: 1, pieces: 5 }] });
    renderWithProviders(<EditInvoicePage />);
    expect(screen.getByTestId("locked-line")).toBeInTheDocument();
    const user = userEvent.setup();
    await user.type(screen.getByPlaceholderText("Search for a product"), "x");
    await user.click(await screen.findByRole("button", { name: /create new product/i }));
    await user.click(screen.getByRole("button", { name: "Save new product" }));
    expect(screen.queryByTestId("locked-line")).toBeNull();
    expect(screen.getByLabelText("Qty")).toBeInTheDocument();
  });

  // W-2713: the pack field waits until it is left; a pack below 2 is refused, never turned into 2.
  const lockedCase = { ...gum, qty: 4, boxes: 2, pieces: 1, unitPrice: 24 };

  it("typing a two-digit pack on a locked line prices it on that pack, on leaving", async () => {
    mockInvoice = invoice({ items: [lockedCase] });
    renderWithProviders(<EditInvoicePage />);
    const user = userEvent.setup();
    const pack = screen.getByPlaceholderText("Pcs / box");
    await user.type(pack, "1");
    expect(pack).toBeInTheDocument();
    await user.keyboard("2");
    expect(pack).toBeInTheDocument();
    expect(pack).toHaveValue("12");
    await user.tab();
    expect(screen.queryByTestId("locked-line")).toBeNull();
    expect(screen.getByTestId("line-amount")).toHaveTextContent("$50.00");
    expect((await review()).items[0]).toMatchObject({ unitsPerBox: 12, boxes: 2, pieces: 1 });
  });

  it("Enter commits the pack", async () => {
    mockInvoice = invoice({ items: [lockedCase] });
    renderWithProviders(<EditInvoicePage />);
    await userEvent.setup().type(screen.getByPlaceholderText("Pcs / box"), "12{Enter}");
    expect(screen.getByTestId("line-amount")).toHaveTextContent("$50.00");
  });

  it("clicking Review straight after typing sends the pack", async () => {
    mockInvoice = invoice({ items: [lockedCase] });
    renderWithProviders(<EditInvoicePage />);
    await userEvent.setup().type(screen.getByPlaceholderText("Pcs / box"), "12");
    expect((await review()).items[0]).toMatchObject({ unitsPerBox: 12, boxes: 2, pieces: 1 });
  });

  it("a pack of 1 leaves the line locked and unpriced", async () => {
    mockInvoice = invoice({ items: [lockedCase] });
    renderWithProviders(<EditInvoicePage />);
    const user = userEvent.setup();
    await user.type(screen.getByPlaceholderText("Pcs / box"), "1");
    await user.tab();
    expect(screen.getByTestId("locked-line")).toBeInTheDocument();
    const sent = (await review()).items[0];
    expect(sent).toMatchObject({ boxes: 2, pieces: 1 });
    expect(sent).not.toHaveProperty("unitsPerBox");
  });

  // W-2722: a refused pack says why, tied to the field, until a new value is typed.
  it("a refused pack says so next to the field, and a valid one clears it", async () => {
    mockInvoice = invoice({ items: [lockedCase] });
    renderWithProviders(<EditInvoicePage />);
    const user = userEvent.setup();
    const pack = screen.getByRole("textbox", { name: "Pieces per box" });
    expect(pack).not.toHaveAttribute("aria-invalid");
    await user.type(pack, "1");
    expect(screen.queryByText("Enter 2 or more")).toBeNull();
    await user.tab();
    expect(screen.getByText("Enter 2 or more")).toHaveAttribute("role", "alert");
    expect(pack).toHaveAttribute("aria-invalid", "true");
    expect(pack).toHaveAccessibleDescription("Enter 2 or more");
    await user.type(pack, "12");
    expect(screen.queryByText("Enter 2 or more")).toBeNull();
    await user.tab();
    expect(screen.queryByTestId("locked-line")).toBeNull();
  });

  it("Void sale tells the person what it does and goes to the invoice", async () => {
    mockInvoice = invoice({ paidAmount: 0, voidSaleOffered: true });
    renderWithProviders(<EditInvoicePage />);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Remove line" }));
    expect(screen.getByText("Everything came back? Void this sale instead.")).toBeInTheDocument();
    expect(screen.queryByText(/give a credit memo instead/i)).toBeNull();
    await user.click(screen.getByRole("button", { name: "Void sale" }));
    const dialog = screen.getByRole("dialog", { name: "Void sale INV-x" });
    await user.type(within(dialog).getByRole("textbox"), "all came back");
    await user.click(within(dialog).getByRole("button", { name: "Void sale" }));
    await waitFor(() => expect(push).toHaveBeenCalledWith("/invoices/inv-1"));
  });
});

describe("W-2583 guards: not a sent sale, as before", () => {
  it.each([
    ["a draft", { status: "DRAFT", editAction: "EDIT", issuedEditOn: false }],
    ["an invoice with no order", { orderId: null }],
  ])("%s keeps its fields editable and its unit refusal", (_n, extra) => {
    mockInvoice = invoice(extra);
    renderWithProviders(<EditInvoicePage />);
    expect(screen.getByText(/can't be edited here yet/i)).toBeInTheDocument();
  });

  it("switch off (the server offers the order edit): not editable", () => {
    mockInvoice = invoice({ editAction: "EDIT_ORDER", editBlocked: { reason: "ORDER_LINKED" } });
    renderWithProviders(<EditInvoicePage />);
    expect(screen.queryByRole("button", { name: /save changes/i })).toBeNull();
  });

  it("an order-linked invoice's locked page offers the order", () => {
    mockInvoice = invoice({
      editAction: "EDIT_ORDER",
      editBlocked: { reason: "ORDER_LINKED", orderId: "o1" },
    });
    renderWithProviders(<EditInvoicePage />);
    expect(screen.getByRole("link", { name: "Open order" })).toHaveAttribute("href", "/orders/o1");
    expect(screen.getByRole("link", { name: "Back to invoice" })).toBeInTheDocument();
  });

  it("an order-less invoice keeps every field open and one line minimum", () => {
    mockInvoice = invoice({ orderId: null, items: [{ ...caseLine, unitLabel: null }] });
    renderWithProviders(<EditInvoicePage />);
    expect(screen.getByLabelText("Disc. $")).toBeEnabled();
    expect(screen.getByLabelText("Tax %")).toBeEnabled();
    expect(screen.getByRole("button", { name: "Remove line" })).toBeDisabled();
  });
});

describe("W-2653 a charge on a sent sale", () => {
  const addCharge = async () => {
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Add a charge" }));
    return user;
  };
  const stored = {
    id: "li-9",
    orderItemId: "oi-9",
    productId: null,
    description: "Delivery",
    qty: 1,
    unitPrice: 10,
    taxRate: 0,
    discount: 0,
  };

  it("sends a name, a quantity and a price, with no product and no id", async () => {
    renderWithProviders(<EditInvoicePage />);
    const user = await addCharge();
    await user.type(screen.getByLabelText("Charge name"), "Delivery");
    await user.type(screen.getAllByLabelText("Unit price")[1], "10");
    const dto = await review();
    expect(dto.items[1]).toMatchObject({ description: "Delivery", qty: 1, unitPrice: 10 });
    expect(dto.items[1].id).toBeUndefined();
    expect(dto.items[1].productId).toBeUndefined();
  });

  it("an untouched charge says what it needs, and nothing is asked of the server", async () => {
    renderWithProviders(<EditInvoicePage />);
    const user = await addCharge();
    await user.click(screen.getByRole("button", { name: /save changes|review changes/i }));
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Enter a name and a price for this charge, or remove it.",
    );
    expect(previewMutate).not.toHaveBeenCalled();
  });

  it("labels the name field, and keeps the label once something is typed", async () => {
    renderWithProviders(<EditInvoicePage />);
    const user = await addCharge();
    await user.type(screen.getByLabelText("Charge name"), "Delivery");
    expect(screen.getByText("Charge name")).toBeInTheDocument();
  });

  it("is not offered without the price right", () => {
    mockPriceAllowed = false;
    renderWithProviders(<EditInvoicePage />);
    expect(screen.queryByRole("button", { name: "Add a charge" })).not.toBeInTheDocument();
  });

  it("a fee only the invoice holds keeps its name", () => {
    mockInvoice = invoice({ items: [caseLine, { ...stored, orderItemId: null }] });
    renderWithProviders(<EditInvoicePage />);
    expect(screen.getByText("Delivery")).toBeInTheDocument();
    expect(screen.queryByDisplayValue("Delivery")).not.toBeInTheDocument();
  });

  it("W-3164: a stored charge's name is open, without the focus, and comes back when left empty", async () => {
    mockInvoice = invoice({ items: [caseLine, stored] });
    renderWithProviders(<EditInvoicePage />);
    const name = screen.getByLabelText("Charge name");
    expect(name).toHaveValue("Delivery");
    expect(name).not.toHaveFocus();
    const user = userEvent.setup();
    await user.clear(name);
    expect(name).toHaveValue("");
    await user.tab();
    expect(name).toHaveValue("Delivery");
    await user.type(name, " to dock 4");
    const dto = await review();
    expect(dto.items[1]).toMatchObject({ id: "li-9", description: "Delivery to dock 4" });
  });

  it("W-3164: a product line's words wait behind a link, and go to the check with its product and count", async () => {
    renderWithProviders(<EditInvoicePage />);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Change the wording, Orange juice" }));
    const words = screen.getByLabelText("Wording, Orange juice");
    expect(words).toHaveFocus();
    await user.clear(words);
    await user.type(words, "Orange juice, no pulp");
    const dto = await review();
    expect(dto.items[0]).toMatchObject({
      id: "li-1",
      productId: "p-oj",
      description: "Orange juice, no pulp",
      qty: 2,
      unitLabel: "Case",
    });
  });
});

describe("W-2956 a line the save leaves", () => {
  it("the saved toast says which line stayed", async () => {
    const notice = "“Gum” stayed on the invoice: a credit memo or return already covers it.";
    previewMutate.mockImplementation((_d, o) => o.onSuccess(preview));
    updateMutate.mockImplementation((_d, o) => o.onSuccess({ status: "SENT", notice }));
    renderWithProviders(<EditInvoicePage />);
    const user = userEvent.setup();
    await user.clear(screen.getByLabelText("Qty"));
    await user.type(screen.getByLabelText("Qty"), "3");
    await review();
    await user.click(screen.getByRole("button", { name: /save changes/i }));
    await waitFor(() =>
      expect(toast).toHaveBeenCalledWith(
        expect.objectContaining({ description: `Saved. ${notice}` }),
      ),
    );
  });
});

describe("W-3353: what the save sends for money left over", () => {
  const correctPayment = { invoiceId: "inv-1", paymentId: "pay-1", from: 100, to: 80 };
  const choices = { credit: 20, correctPayment };
  const answer = { ...preview, creditCreated: 20, totalAfter: 80, stock: [], retryable: false };
  const asking = {
    ...preview,
    paid: 100,
    totalAfter: 80,
    saleEdit: {
      shippedCuts: [],
      byAnswer: { KEPT: { ...answer, choices }, CAME_BACK: { ...answer, choices } },
    },
  };
  const save = () => userEvent.setup().click(screen.getByRole("button", { name: /save changes/i }));
  const sent = () => updateMutate.mock.calls.at(-1)![0];
  const open = async (checked: object) => {
    previewMutate.mockImplementation((_d, o) => o.onSuccess(checked));
    renderWithProviders(<EditInvoicePage />);
    await review();
  };

  it.each<[string, Record<string, unknown>, object, boolean[]]>([
    ["saved only a note: the payment stays chosen", { notes: "gate code" }, {}, [false, true]],
    [
      "lowered the payment: nothing stays chosen",
      { payments: [{ id: "pay-1", amount: 90, status: "PAID" }] },
      { credit: 10, correctPayment: { ...correctPayment, from: 90 } },
      [false, false],
    ],
    [
      "recorded a payment: nothing stays chosen",
      { payments: [{ id: "pay-2", amount: 10, status: "PAID" }] },
      { credit: 30 },
      [false, false],
    ],
  ])("someone else %s", async (_n, fresh, moved, chosen) => {
    await open(asking);
    const user = userEvent.setup();
    await user.click(screen.getByRole("radio", { name: /typed wrong/ }));
    const next = { ...answer, choices: { ...choices, ...moved } };
    const saleEdit = { shippedCuts: [], byAnswer: { KEPT: next, CAME_BACK: next } };
    previewMutate.mockImplementation((_d, o) => o.onSuccess({ ...asking, saleEdit }));
    updateMutate.mockImplementationOnce((_d, o) =>
      o.onError({ response: { status: 409, data: { code: "INVOICE_STALE" } } }),
    );
    mockFresh = invoice({ updatedAt: "2026-12-02T00:00:00.000Z", ...fresh });
    await save();
    await waitFor(() => expect(previewMutate).toHaveBeenCalledTimes(2));
    const group = await screen.findByRole("radiogroup", { name: /customer paid/ });
    const on = within(group).getAllByRole<HTMLInputElement>("radio");
    expect(on.map((r) => r.checked)).toEqual(chosen);
    expect(screen.getByRole("alert")).toHaveTextContent(/^Nothing was saved yet\. /);
    expect(updateMutate).toHaveBeenCalledTimes(1);
  });

  it("the review's question goes with the save, beside the checked body", async () => {
    await open(asking);
    await save();
    expect(sent()).toStrictEqual({
      ...previewMutate.mock.calls[0][0],
      paidCut: { answer: "CREDIT", credit: 20 },
    });
  });

  it("no question: the save is the checked body, as before", async () => {
    await open(preview);
    await save();
    expect(sent()).toStrictEqual(previewMutate.mock.calls[0][0]);
  });

  it.each<[string, object]>([
    ["a sale", { code: "ORDER_EDIT_WOULD_OVERPAY", projectedTotal: 80 }],
    ["no order", { code: "INVOICE_TOTAL_BELOW_PAID", newTotal: 80 }],
  ])("%s refused with new figures: asks again, then sends that answer", async (_n, refusal) => {
    const now = { credit: 10, correctPayment: { ...correctPayment, from: 90 }, changed: true };
    const more = { paid: 90, excess: 10, choices: now };
    const data = { ...refusal, ...more };
    updateMutate.mockImplementationOnce((_d, o) => o.onError({ response: { status: 409, data } }));
    await open(asking);
    await save();
    const group = await screen.findByRole("radiogroup", {
      name: "The customer paid $90.00. The new total is $80.00.",
    });
    expect(group).toHaveAccessibleDescription(PAYMENTS_CHANGED);
    expect(screen.getByRole("button", { name: /save changes/i })).toBeDisabled();
    expect(toast).not.toHaveBeenCalled();
    await userEvent.setup().click(within(group).getByRole("radio", { name: /typed wrong/ }));
    await save();
    expect(updateMutate).toHaveBeenCalledTimes(2);
    expect(sent().paidCut).toStrictEqual({
      answer: "PAYMENT",
      paymentId: "pay-1",
      from: 90,
      to: 80,
    });
  });

  /** The money left over, as the review says it, and the save that follows. */
  const saysThenSaves = async (checked: object) => {
    previewMutate.mockImplementation((_d, o) => o.onSuccess(checked));
    renderWithProviders(<EditInvoicePage />);
    // a limited person's button on an invoice with no order reads "Review changes"
    const toReview = screen.getByRole("button", { name: /^(save|review) changes$/i });
    await userEvent.setup().click(toReview);
    const review = screen.getByTestId("issued-edit-review");
    const said = within(review).getByTestId(/^(credit-created|paid-cut-credit)$/);
    expect(screen.queryByRole("radiogroup")).toBeNull();
    const words = [...(said.querySelectorAll("p").length ? said.querySelectorAll("p") : [said])];
    await save();
    expect(sent()).toStrictEqual(previewMutate.mock.calls[0][0]);
    return words.map((p) => p.textContent);
  };
  // the server's answer to a ready-made access: the amount, that credit moves, no choice (open-answers.ts)
  const limitedAnswer = { ...answer, creditMoved: true };

  const plainLine = { id: "li-1", productId: "p-mint", description: "Mint", qty: 2, unitPrice: 50 };
  it.each<[string, Record<string, unknown>, object, string]>([
    [
      "a sale",
      {},
      {
        saleEdit: { shippedCuts: [], byAnswer: { KEPT: limitedAnswer, CAME_BACK: limitedAnswer } },
      },
      "$20.00 becomes credit for the customer",
    ],
    [
      "no order",
      { orderId: null, items: [plainLine] },
      { creditCreated: 20 },
      "$20.00 becomes customer credit.",
    ],
  ])(
    "limited staff, %s: the words, no question, the save as checked",
    async (_n, own, more, words) => {
      mockLimited = true;
      mockInvoice = invoice(own);
      expect(await saysThenSaves({ ...preview, paid: 100, totalAfter: 80, ...more })).toEqual([
        words,
      ]);
    },
  );

  it("money over on a second invoice: the amount that becomes credit, and no question", async () => {
    const over = { ...answer, creditCreated: undefined, creditInAll: 10, totalAfter: 120 };
    const saleEdit = { shippedCuts: [], byAnswer: { KEPT: over, CAME_BACK: over } };
    expect(await saysThenSaves({ ...preview, paid: 100, totalAfter: 120, saleEdit })).toEqual([
      "$10.00 becomes credit for Acme",
      "After you save, find it on Acme's Billing tab to hand it back or use it.",
    ]);
  });
});

/** Every kind of edit on the invoice page: the exact body saved and the words of the review. Only a paid one asks. */
describe("W-3353: each kind of edit on a paid, part paid and unpaid invoice", () => {
  const type = (field: HTMLElement, value: string) =>
    fireEvent.change(field, { target: { value } });
  type Line = Record<string, unknown>;
  const EDITS: Record<string, { does: () => void; total: number; head?: Line; line?: Line }> = {
    price: {
      does: () => type(screen.getByLabelText("Unit price"), "15"),
      total: 30,
      line: { unitPrice: 15 },
    },
    quantity: { does: () => type(screen.getByLabelText("Qty"), "1"), total: 20, line: { qty: 1 } },
    note: {
      does: () => type(screen.getByPlaceholderText(/add any notes/i), "gate code 4"),
      total: 40,
      head: { notes: "gate code 4" },
    },
    discount: {
      does: () => type(screen.getByLabelText(/invoice discount/i), "10"),
      total: 30,
      head: { discount: 10 },
    },
    "no change": { does: () => {}, total: 40 },
  };
  const STATES = { paid: [40, "PAID"], "part paid": [10, "PARTIAL"], unpaid: [0, "SENT"] } as const;
  const WORD = { paid: "Paid", "part paid": "Part paid", unpaid: "Issued" };
  const BODY = {
    id: "inv-1",
    expectedUpdatedAt: "2026-12-01T10:00:00.000Z",
    issueDate: "2026-09-20",
    dueDate: undefined,
    discount: 0,
    shippingFee: 0,
    notes: "",
    terms: "",
    paymentTermsLabel: "",
    referenceNumber: "",
    subject: "",
    items: [
      {
        id: "li-1",
        productId: "p-oj",
        description: "Orange juice",
        qty: 2,
        unitLabel: "Case",
        unitPrice: 20,
        taxRate: 0,
        discount: 0, // W-3164: a sale line sends its discount
      },
    ],
  };
  const ROWS = (Object.keys(STATES) as Array<keyof typeof STATES>).flatMap((state) =>
    Object.keys(EDITS).map((kind) => [state, kind] as const),
  );

  it.each(ROWS)("%s, %s", async (state, kind) => {
    const { does, total, head, line } = EDITS[kind];
    const [paid, status] = STATES[state];
    const over = paid - total;
    // the server's part: money left over only where the paid total went down
    const choices = {
      credit: over,
      correctPayment: { invoiceId: "inv-1", paymentId: "pay-1", from: paid, to: total },
    };
    const answer = {
      ...preview,
      paid,
      totalAfter: total,
      balanceAfter: Math.max(total - paid, 0),
      statusBefore: status,
      statusAfter: over >= 0 && paid ? "PAID" : status,
      stock: [],
      retryable: false,
      ...(over > 0 ? { creditCreated: over, choices } : {}),
    };
    mockInvoice = invoice({
      status,
      payments: paid ? [{ id: "pay-1", amount: paid, method: "CASH", status: "PAID" }] : [],
    });
    previewMutate.mockImplementation((_d, o) =>
      o.onSuccess({
        ...answer,
        saleEdit: { shippedCuts: [], byAnswer: { KEPT: answer, CAME_BACK: answer } },
      }),
    );
    renderWithProviders(<EditInvoicePage />);
    does();
    await review();
    const money = (n: number) => `$${n}.00`;
    const asks = over > 0;
    const question = asks
      ? `The customer paid $40.00. The new total is ${money(total)}.Leave ${money(over)} as credit` +
        `After you save, find it on Acme's Billing tab to hand it back or use it.` +
        `The payment was typed wrong. Change it to ${money(total)}`
      : "";
    expect(screen.getByTestId("issued-edit-review").textContent).toBe(
      `What changes${question}Total$40.00 → ${money(total)}Paid${money(paid)}` +
        `New balance${money(Math.max(total - paid, 0))}Status${WORD[state]}Stock doesn't change.` +
        `Why are you changing this? (optional)0/500Save changesBack to editing`,
    );
    expect(screen.queryAllByRole("radiogroup")).toHaveLength(asks ? 1 : 0);
    await userEvent.setup().click(screen.getByRole("button", { name: /save changes/i }));
    expect(updateMutate.mock.calls.map((c) => c[0])).toStrictEqual([
      {
        ...BODY,
        ...head,
        items: [{ ...BODY.items[0], ...line }],
        ...(asks ? { paidCut: { answer: "CREDIT", credit: over } } : {}),
      },
    ]);
  });
});
