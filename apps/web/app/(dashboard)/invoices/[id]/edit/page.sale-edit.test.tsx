import * as React from "react";
import userEvent from "@testing-library/user-event";
import { act, fireEvent, renderWithProviders, screen, waitFor, within } from "@/test-utils/render";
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
const createdProduct = { id: "p-new", name: "New soda", pricePerUnit: 3, unitsPerBox: null };

jest.mock("@/lib/api/my-permissions", () => ({
  ...jest.requireActual("@/lib/api/my-permissions"),
  usePriceEditAllowed: () => mockPriceAllowed,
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
    for (const name of [/invoice discount/i, /shipping fee/i, "Disc. $", "Tax %"])
      expect(screen.getByLabelText(name)).toBeDisabled();
    expect(screen.getByText(/discount is fixed once/i)).toBeInTheDocument();
    expect(screen.getByText(/shipping is fixed once/i)).toBeInTheDocument();
    expect(screen.getByText(/line discount and tax stay/i)).toBeInTheDocument();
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
        "A payment of $50.00 came in. Your changes are kept. Check them and save again.",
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
        "Orange juice already has this change. Check the new total, then save again.",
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
        "This invoice changed while you were editing. You see the newest version, with what you typed.",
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
        "Orange juice is already lowered to 1 Case, and what went back on the shelf is already chosen.",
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
        "The due date and Orange juice changed while you were editing. Yours is kept. Check the new total, then save again.",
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
        "Orange juice is already taken off, and what went back on the shelf is already chosen.",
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
        "Orange juice is already taken off. Check the new total, then save again.",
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
        "This invoice changed while you were editing. You see the newest version, with what you typed.",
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

  it("a stored charge with no line on the order keeps its name", () => {
    mockInvoice = invoice({ items: [caseLine, { ...stored, orderItemId: null }] });
    renderWithProviders(<EditInvoicePage />);
    expect(screen.getByText("Delivery")).toBeInTheDocument();
    expect(screen.queryByDisplayValue("Delivery")).not.toBeInTheDocument();
  });

  it("W-3288: a stored charge and a unit line can be renamed, and nothing takes the focus", async () => {
    mockInvoice = invoice({ items: [caseLine, stored] });
    renderWithProviders(<EditInvoicePage />);
    const [unit, charge] = screen.getAllByLabelText("Name on this invoice");
    expect(document.body).toHaveFocus();
    expect(unit).toHaveClass("max-md:h-11");
    fireEvent.change(unit!, { target: { value: "Fresh juice" } });
    fireEvent.change(charge!, { target: { value: "Freight" } });
    const [line, fee] = (await review()).items;
    expect(line).toMatchObject({
      id: "li-1",
      productId: "p-oj",
      description: "Fresh juice",
      qty: 2,
      unitLabel: "Case",
      unitPrice: 20,
    });
    expect(fee).toMatchObject({ id: "li-9", description: "Freight", qty: 1, unitPrice: 10 });
  });

  it.each([
    ["Classic", "Orange juice", "Orange juice - Classic"],
    ["classic ", "Orange juice", "Orange juice - Classic"],
    ["Classic fresh", "Orange juice", "Classic fresh"],
    ["Classic", null, "Classic"], // no family to name: as the invoice shows it
  ])("W-3288: a unit line named %j in family %s is sent as %s", async (text, family, sent) => {
    const parent = family ? { name: family } : null;
    const product = { id: "p-oj", name: "Classic", parentProductId: "p-fam", parent };
    mockInvoice = invoice({
      items: [{ ...caseLine, description: "Orange juice - Classic", product }],
    });
    renderWithProviders(<EditInvoicePage />);
    const user = userEvent.setup();
    const field = screen.getByLabelText("Name on this invoice");
    await user.clear(field);
    await user.type(field, text);
    expect(field).toHaveValue(text); // not while typing
    await user.click(screen.getByRole("button", { name: /save changes/i })); // straight from the field
    expect(field).toHaveValue(sent);
    expect(previewMutate.mock.calls.at(-1)![0].items[0]).toMatchObject({ description: sent });
  });

  it("W-3288: Save completes a unit line's bare name while the field still has the focus", () => {
    const parent = { name: "Orange juice" };
    const product = { id: "p-oj", name: "Classic", parentProductId: "p-fam", parent };
    mockInvoice = invoice({ items: [{ ...caseLine, description: "Old name", product }] });
    renderWithProviders(<EditInvoicePage />);
    const field = screen.getByLabelText("Name on this invoice");
    const left = jest.fn();
    field.addEventListener("focusout", left);
    act(() => field.focus());
    fireEvent.change(field, { target: { value: "Classic" } });
    fireEvent.click(screen.getByRole("button", { name: /save changes/i }));
    expect(left).not.toHaveBeenCalled();
    expect(previewMutate.mock.calls.at(-1)![0].items[0]).toMatchObject({
      description: "Orange juice - Classic",
    });
    expect(field).toHaveValue("Orange juice - Classic");
  });

  it("W-3288: an emptied name is asked for, and nothing is sent", async () => {
    renderWithProviders(<EditInvoicePage />);
    fireEvent.change(screen.getByLabelText("Name on this invoice"), { target: { value: " " } });
    await userEvent.setup().click(screen.getByRole("button", { name: /save changes/i }));
    expect(screen.getByRole("alert")).toHaveTextContent("Enter a name for every line.");
    expect(previewMutate).not.toHaveBeenCalled();
  });
});

describe("W-3288 the words of a product line on a sent sale", () => {
  const gum = {
    id: "li-2",
    orderItemId: "oi-2",
    productId: "p-2",
    description: "Gum",
    qty: 4,
    unitPrice: 1,
  };
  const typed = async (text: string) => {
    const user = userEvent.setup();
    const box = screen.getAllByPlaceholderText("Search for a product")[0]!;
    await user.clear(box);
    await user.type(box, text);
    return { user, box };
  };
  const use = () => screen.queryByRole("button", { name: /^Use / });

  it("typing and leaving restores the name", async () => {
    mockInvoice = invoice({ items: [gum] });
    renderWithProviders(<EditInvoicePage />);
    const { user, box } = await typed("Mint gum");
    await user.tab();
    expect(box).toHaveValue("Gum");
    expect((await review()).items[0]).toMatchObject({ description: "Gum" });
  });

  it("the first row uses the typed name; product, price and quantity stay", async () => {
    mockInvoice = invoice({ items: [gum] });
    renderWithProviders(<EditInvoicePage />);
    const { user, box } = await typed("Mint gum ");
    const row = await screen.findByRole("button", { name: 'Use "Mint gum" on this invoice' });
    expect(row).toHaveClass("min-h-11");
    expect(row.closest("ul")!.querySelector("button")).toBe(row);
    await user.click(row);
    expect(box).toHaveValue("Mint gum");
    expect((await review()).items[0]).toMatchObject({
      id: "li-2",
      productId: "p-2",
      description: "Mint gum",
      qty: 4,
      unitPrice: 1,
    });
  });

  it("is not offered while the text is the line's own", async () => {
    mockInvoice = invoice({ items: [gum] });
    renderWithProviders(<EditInvoicePage />);
    await typed("Gum");
    await screen.findByRole("button", { name: /^Mint/ });
    expect(use()).toBeNull();
  });

  it("is not offered for a variant's bare name, which the save refuses", async () => {
    const product = { id: "p-2", name: "Classic", variantName: "Mint", parentProductId: "p-fam" };
    mockInvoice = invoice({ items: [{ ...gum, description: "Gum - Classic", product }] });
    renderWithProviders(<EditInvoicePage />);
    for (const [text, offered] of [
      ["classic ", false],
      ["MINT", false],
      ["Classic mint", true],
    ] as const) {
      await typed(text);
      await screen.findByRole("button", { name: /^Mint/ });
      expect(!!use()).toBe(offered);
    }
  });

  it("an old variant whose own name is the full name: that name is offered again", async () => {
    const product = {
      ...{ id: "p-2", name: "Gum - Classic", parentProductId: "p-fam" },
      parent: { name: "Gum" },
    };
    mockInvoice = invoice({ items: [{ ...gum, description: "Right name", product }] });
    renderWithProviders(<EditInvoicePage />);
    await typed("Gum - Classic");
    expect(await screen.findByRole("button", { name: /^Use "Gum - Classic"/ })).toBeVisible();
  });

  it("a name and a count typed while the line went to a unit: the notice says the name wasn't kept", async () => {
    mockInvoice = invoice({ items: [gum] });
    previewMutate.mockImplementation((_d, o) => o.onSuccess(preview));
    updateMutate.mockImplementation((_d, o) =>
      o.onError({ response: { status: 409, data: { code: "INVOICE_STALE" } } }),
    );
    renderWithProviders(<EditInvoicePage />);
    const { user } = await typed("Mint gum");
    await user.click(await screen.findByRole("button", { name: /^Use / }));
    await user.clear(screen.getByLabelText("Qty"));
    await user.type(screen.getByLabelText("Qty"), "5");
    await review();
    mockFresh = invoice({
      updatedAt: "2026-12-02T00:00:00.000Z",
      items: [{ ...gum, qty: 24, unitsPerBox: 24, unitLabel: "Case", unitPrice: 20 }],
    });
    await user.click(screen.getByRole("button", { name: /save changes/i }));
    expect(
      await screen.findByText(
        "Gum changed while you were editing. Yours is kept. Check the new total, then save again. The new name of Gum wasn't kept. Type it again after you save.",
      ),
    ).toBeInTheDocument();
  });

  it.each([
    ["a draft", { status: "DRAFT", orderId: null, items: [gum] }],
    ["two rows of one order line", { items: [gum, { ...gum, id: "li-3" }] }],
  ])("is not offered on %s", async (_n, extra) => {
    mockInvoice = invoice(extra);
    renderWithProviders(<EditInvoicePage />);
    const user = userEvent.setup();
    await user.type(screen.getAllByDisplayValue("Gum")[0]!, "x");
    await screen.findByRole("button", { name: /^Mint/ });
    expect(use()).toBeNull();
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
