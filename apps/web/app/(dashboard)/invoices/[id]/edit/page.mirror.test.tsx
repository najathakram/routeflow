import * as React from "react";
import userEvent from "@testing-library/user-event";
import { act, fireEvent, renderWithProviders, screen, waitFor } from "@/test-utils/render";
import { isIssuedEditLocalRefusal } from "@/lib/issued-edit-local-refusal";
import EditInvoicePage from "./page";

/** W-2593: the draft invoice of an order not yet delivered, edited from the invoice. */
let mockInvoice: Record<string, unknown>;
let mockChecking = false;
const refetch = jest.fn();
const updateMutate = jest.fn();
const previewMutate = jest.fn();
const toast = jest.fn();
const push = jest.fn();
const replace = jest.fn();
const voidMutate = jest.fn();
let mockOrder: Record<string, unknown> | undefined;

jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "inv-1" }),
  useRouter: () => ({ push, replace, back: jest.fn() }),
}));
let mockLed = true;
jest.mock("@/lib/invoice-first-business", () => ({
  ...jest.requireActual("@/lib/invoice-first-business"),
  useInvoiceLedSwitch: () => mockLed,
}));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast }),
}));
jest.mock("@/lib/api/invoices", () => ({
  useInvoice: () => ({ data: mockInvoice, isLoading: false, isError: false, refetch }),
  useUpdateInvoice: () => ({ mutate: updateMutate, mutateAsync: jest.fn(), isPending: false }),
  useVoidInvoice: () => ({ mutate: voidMutate, isPending: false }),
}));
jest.mock("@/lib/api/orders", () => ({
  ...jest.requireActual("@/lib/api/orders"),
  useOrder: (id: string) => ({ data: id ? mockOrder : undefined }),
}));
jest.mock("@/lib/api/invoice-issued-edit", () => ({
  useInvoiceEditPreview: () => ({ mutate: previewMutate, isPending: mockChecking }),
}));
jest.mock("@/lib/api/customers", () => ({
  useCustomers: () => ({ data: undefined }),
  useCustomer: () => ({ data: undefined, isLoading: false }),
  useCustomerPrices: () => ({ data: undefined, isLoading: false }),
}));
jest.mock("@/lib/api/products", () => ({
  useProductsByIds: () => ({ data: [] }),
  useProducts: () => ({ data: undefined }),
}));
jest.mock("@/lib/api-client", () => ({ apiClient: { get: jest.fn(), post: jest.fn() } }));
jest.mock("@/components/InlineCreateProductModal", () => ({
  InlineCreateProductModal: () => null,
}));
jest.mock("@/components/BarcodeScannerButton", () => ({ BarcodeScannerButton: () => null }));

const gum = {
  id: "li-1",
  orderItemId: "oi-1",
  productId: "p1",
  description: "Gum",
  qty: 3,
  unitPrice: 12,
  taxRate: 0,
  discount: 0,
};
const invoice = (extra: Record<string, unknown> = {}) => ({
  id: "inv-1",
  invoiceNumber: "INV-x",
  customerId: "c1",
  orderId: "o1",
  order: { status: "PENDING", orderNumber: "1042" },
  status: "DRAFT",
  pendingMirror: true,
  editAction: "EDIT_ORDER",
  linesEditableBeforeDelivery: true,
  orderRevisionNumber: 7,
  issueDate: "2026-12-20T00:00:00.000Z",
  updatedAt: "2026-12-21T10:00:00.000Z",
  discount: 0,
  shippingFee: 0,
  items: [gum],
  payments: [],
  ...extra,
});

const answer = (extra: Record<string, unknown> = {}) => ({
  route: "in_place",
  wouldRefuse: null,
  retryable: false,
  statusAfter: "DRAFT",
  totalAfter: 48,
  subtotalAfter: 48,
  taxAfter: 0,
  taxDifference: 0,
  balanceAfter: 48,
  stock: [],
  ...extra,
});
const preview = (extra: Record<string, unknown> = {}) => ({
  route: "in_place",
  orderId: "o1",
  periodKey: null,
  stockOwner: "order",
  statusBefore: "DRAFT",
  statusAfter: "DRAFT",
  totalBefore: 36,
  totalAfter: 48,
  taxBefore: 0,
  taxAfter: 0,
  taxDifference: 0,
  balanceAfter: 48,
  paid: 0,
  excess: 0,
  creditedBefore: 0,
  wouldRefuse: null,
  stockEffect: [],
  resyncs: {},
  saleEdit: { shippedCuts: [], byAnswer: { KEPT: answer(extra), CAME_BACK: answer(extra) } },
});
const refusal = (code: string, status = 400, message = "Server says: Delivery fee.") => ({
  response: { status, data: { code, message } },
});

const user = () => userEvent.setup();
const setQty = async (to: string) => {
  const u = user();
  await u.clear(screen.getByLabelText("Qty"));
  await u.type(screen.getByLabelText("Qty"), to);
};
const press = (name: RegExp | string) => user().click(screen.getByRole("button", { name }));

beforeEach(() => {
  [updateMutate, previewMutate, toast, push, replace].forEach((m) => m.mockReset());
  mockInvoice = invoice();
  mockChecking = false;
  mockLed = true;
  mockOrder = { id: "o1", orderCreditNotes: [] };
});

describe("pending mirror: lines editable", () => {
  it("opens the form: no redirect to the order", () => {
    renderWithProviders(<EditInvoicePage />);
    expect(replace).not.toHaveBeenCalled();
    expect(screen.getByLabelText("Qty")).toHaveValue("3.000");
    expect(screen.queryByText(/can't be changed here before delivery/i)).toBeNull();
  });

  it("locks the issue date with its reason; the discounts and the shipping are open (W-3150, W-3164)", () => {
    renderWithProviders(<EditInvoicePage />);
    for (const name of [/invoice discount/i, /shipping fee/i, "Disc. $"])
      expect(screen.getByLabelText(name)).toBeEnabled();
    for (const name of [/issue date/i, "Tax %"]) expect(screen.getByLabelText(name)).toBeDisabled();
    expect(
      screen.getByText(/issue date can't be changed until the order is delivered/i),
    ).toBeVisible();
    expect(screen.queryByText(/(discount|shipping) can't be changed until/i)).toBeNull();
  });

  it("W-3150: a discount alone goes to the review with the order's revision", async () => {
    previewMutate.mockImplementation((_d, o) => o.onSuccess(preview()));
    renderWithProviders(<EditInvoicePage />);
    fireEvent.change(screen.getByLabelText(/invoice discount/i), { target: { value: "10" } });
    await press("Save changes");
    expect(updateMutate).not.toHaveBeenCalled();
    const body = previewMutate.mock.calls[0][0];
    expect(body).toMatchObject({ discount: 10, shippingFee: 0 });
    expect(body.expectedOrderRevisionNumber).toBe(invoice().orderRevisionNumber);
    expect(screen.getByText("Order #1042 changes too.")).toBeVisible();
  });

  it("qty 3 to 4: review says the order changes too, Save both saves with the opened revision", async () => {
    previewMutate.mockImplementation((_d, o) => o.onSuccess(preview()));
    const { rerender } = renderWithProviders(<EditInvoicePage />);
    await setQty("4");
    mockInvoice = invoice({ orderRevisionNumber: 8 }); // a later refetch
    rerender(<EditInvoicePage />);
    await press("Save changes");

    expect(previewMutate.mock.calls[0][0]).toMatchObject({ expectedOrderRevisionNumber: 7 });
    expect(updateMutate).not.toHaveBeenCalled();
    expect(screen.getByText("Order #1042 changes too.")).toBeInTheDocument();
    expect(screen.queryByText(/goes back to Pending/)).toBeNull();
    expect(screen.queryByLabelText(/why are you changing/i)).toBeNull();
    expect(screen.getByRole("button", { name: "Back" })).toBeInTheDocument();

    await press("Save both");
    const [body, options] = updateMutate.mock.calls[0];
    expect(body).toMatchObject({ expectedOrderRevisionNumber: 7 });
    expect(body.items[0]).toMatchObject({ qty: 4 });
    expect(body).not.toHaveProperty("revisionReason");
    act(() => options.onSuccess({ status: "DRAFT" }));
    expect(toast).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Saved. The order changed too." }),
    );
    await waitFor(() => expect(push).toHaveBeenCalledWith("/invoices/inv-1"));
  });

  // a picked memo settles after the save, so the dry run's balance is not what will be due
  it.each([
    ["no picked credit memo", [], 1],
    ["a picked credit memo", [{ id: "ocn-1", creditNoteId: "cn-1" }], 0],
  ])("%s: the review's balance row", async (_name, orderCreditNotes, rows) => {
    mockOrder = { id: "o1", orderCreditNotes };
    previewMutate.mockImplementation((_d, o) => o.onSuccess(preview()));
    renderWithProviders(<EditInvoicePage />);
    await setQty("4");
    await press("Save changes");
    expect(screen.queryAllByText("New balance")).toHaveLength(rows);
  });

  it("says when the order goes back to Pending", async () => {
    previewMutate.mockImplementation((_d, o) => o.onSuccess(preview({ orderBackToPending: true })));
    renderWithProviders(<EditInvoicePage />);
    await setQty("4");
    await press("Save changes");
    expect(screen.getByText("Order #1042 goes back to Pending.")).toBeInTheDocument();
  });

  it("lines untouched: only the invoice's details are sent, with no review", async () => {
    renderWithProviders(<EditInvoicePage />);
    await user().type(screen.getByPlaceholderText(/add any notes/i), "gate code 4");
    await press("Save changes");
    expect(previewMutate).not.toHaveBeenCalled();
    const body = updateMutate.mock.calls[0][0];
    expect(body).toMatchObject({ id: "inv-1", notes: "gate code 4" });
    for (const key of [
      "items",
      "discount",
      "shippingFee",
      "issueDate",
      "expectedOrderRevisionNumber",
    ])
      expect(body).not.toHaveProperty(key);
  });

  it("a unit line keeps its count and sends no free units", async () => {
    mockInvoice = invoice({
      items: [
        {
          ...gum,
          qty: 48,
          boxes: 2,
          pieces: 0,
          unitsPerBox: 24,
          unitLabel: "Case",
          promoFreeUnits: 1,
        },
      ],
    });
    previewMutate.mockImplementation((_d, o) => o.onSuccess(preview()));
    renderWithProviders(<EditInvoicePage />);
    expect(screen.getByLabelText("Qty")).toHaveValue("2");
    await setQty("3");
    await press("Save changes");
    const line = previewMutate.mock.calls[0][0].items[0];
    expect(line).toMatchObject({ qty: 3, unitLabel: "Case" });
    expect(line).not.toHaveProperty("promoFreeUnits");
  });

  it.each(["ORDER_REVISION_STALE", "ORDER_CHANGED_DURING_EDIT", "INVOICE_STALE"])(
    "%s on save: the stale notice with Reload, and nothing saves again",
    async (code) => {
      previewMutate.mockImplementation((_d, o) => o.onSuccess(preview()));
      renderWithProviders(<EditInvoicePage />);
      await setQty("4");
      await press("Save changes");
      await press("Save both");
      act(() => updateMutate.mock.calls[0][1].onError(refusal(code, 409)));
      expect(screen.getByTestId("invoice-stale-notice")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Reload" })).toBeInTheDocument();
      expect(updateMutate).toHaveBeenCalledTimes(1);
      expect(toast).not.toHaveBeenCalled();
    },
  );

  // The dry run answers a refusal with 200 and `wouldRefuse`; only a token check or a validation throws.
  const refused = (code: string) => {
    const dead = { route: "through_order", statusAfter: null, totalAfter: null, wouldRefuse: code };
    return { ...preview(dead), route: "through_order" };
  };
  const fee = { ...gum, id: "li-fee", orderItemId: null, productId: null, description: "Fee" };
  const checkAt = async (given: unknown) => {
    previewMutate.mockImplementation((_d, o) => o.onSuccess(given));
    renderWithProviders(<EditInvoicePage />);
    await setQty("4");
    await press("Save changes");
  };
  const staleShown = () => {
    expect(screen.queryByTestId("issued-edit-review")).toBeNull();
    expect(screen.getByTestId("invoice-stale-notice")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Reload" })).toBeInTheDocument();
    expect(screen.getByLabelText("Qty")).toHaveValue("4.000");
    expect(updateMutate).not.toHaveBeenCalled();
    expect(toast).not.toHaveBeenCalled();
  };

  it.each(["ORDER_REVISION_STALE", "ORDER_CHANGED_DURING_EDIT"])(
    "%s answered at the check: the stale notice with Reload, no review",
    async (code) => {
      await checkAt(refused(code));
      staleShown();
    },
  );

  it("a stale order thrown at the check shows the notice and keeps the typing", async () => {
    previewMutate.mockImplementation((_d, o) => o.onError(refusal("ORDER_REVISION_STALE", 409)));
    renderWithProviders(<EditInvoicePage />);
    await setQty("4");
    await press("Save changes");
    staleShown();
  });

  it("delivered meanwhile, answered with no sale edit: the stale notice with Reload", async () => {
    await checkAt({ ...preview(), saleEdit: undefined, route: "through_order" });
    staleShown();
  });

  it.each([
    ["delivered meanwhile", { pendingMirror: false, linesEditableBeforeDelivery: false }, 1, 0],
    ["still a pending draft", {}, 0, 1],
  ])("a 400 with no code at the check, %s", async (_n, now, notices, toasts) => {
    mockInvoice = invoice({
      items: [{ ...gum, qty: 48, boxes: 2, pieces: 0, unitsPerBox: 24, unitLabel: "Case" }],
    });
    previewMutate.mockImplementation((_d, o) =>
      o.onError({ response: { status: 400, data: { message: "Bad Request" } } }),
    );
    refetch.mockResolvedValue({ data: invoice(now) });
    renderWithProviders(<EditInvoicePage />);
    await setQty("3");
    await press("Save changes");
    await waitFor(() =>
      expect(screen.queryAllByTestId("invoice-stale-notice")).toHaveLength(notices),
    );
    expect(toast).toHaveBeenCalledTimes(toasts);
  });

  it.each([
    ["delivered meanwhile", { pendingMirror: false, linesEditableBeforeDelivery: false }, 1, 0],
    ["still a pending draft", {}, 0, 1],
  ])("a 400 with no code at Save both, %s", async (_n, now, notices, toasts) => {
    mockInvoice = invoice({
      items: [{ ...gum, qty: 48, boxes: 2, pieces: 0, unitsPerBox: 24, unitLabel: "Case" }],
    });
    previewMutate.mockImplementation((_d, o) => o.onSuccess(preview()));
    refetch.mockResolvedValue({ data: invoice(now) });
    renderWithProviders(<EditInvoicePage />);
    await setQty("3");
    await press("Save changes");
    await press("Save both");
    const [sent, on] = updateMutate.mock.calls[0];
    const bare = { response: { status: 400, data: { message: "Bad Request" } } };
    await act(async () => on.onError(bare, sent));
    expect(screen.queryAllByTestId("invoice-stale-notice")).toHaveLength(notices);
    expect(toast).toHaveBeenCalledTimes(toasts);
  });

  it("W-2871: 0 Cases + 8 pcs on an order delivered meanwhile: Reload, no raw sentence", async () => {
    const loose = { qty: 8, boxes: 0, pieces: 8, unitsPerBox: 12, unitLabel: "Case", subtotal: 8 };
    mockInvoice = invoice({ items: [{ ...gum, ...loose }] });
    // the server's answer there (assertNoUnitLineOnIssuedEdit): 400 with no code
    const message = "Selling by a unit can't be set on an invoice edit yet.";
    previewMutate.mockImplementation((_d, o) =>
      o.onError({ response: { status: 400, data: { statusCode: 400, message } } }),
    );
    refetch.mockResolvedValue({
      data: invoice({ pendingMirror: false, linesEditableBeforeDelivery: false }),
    });
    renderWithProviders(<EditInvoicePage />);
    await user().type(screen.getByLabelText("Unit price"), "1");
    await press("Save changes");
    await waitFor(() => expect(screen.getByTestId("invoice-stale-notice")).toBeInTheDocument());
    expect(screen.getByRole("button", { name: "Reload" })).toBeInTheDocument();
    expect(toast).not.toHaveBeenCalled();
  });

  const ONLY =
    "This is the only product on this invoice. Void this invoice, then take it off on the order.";
  const MANY =
    "These are the only products on this invoice. Void this invoice, then take them off on the order.";
  const removeFirst = () => user().click(screen.getAllByRole("button", { name: "Remove line" })[0]);

  it.each([
    [1, ONLY],
    [2, MANY],
  ])("%s product(s) off with a fee left: the way out, no review", async (n, words) => {
    mockInvoice = invoice({
      items: [...[gum, { ...gum, id: "li-2", orderItemId: "oi-2" }].slice(0, n), fee],
    });
    // answered later, as a request is
    previewMutate.mockImplementation((_d, o) =>
      setTimeout(() => act(() => o.onSuccess(refused("ORDER_EDIT_EMPTIES_INVOICE")))),
    );
    renderWithProviders(<EditInvoicePage />);
    for (let i = 0; i < n; i++) await removeFirst();
    await press("Save changes");
    await screen.findByText(words);
    expect(screen.queryByTestId("issued-edit-review")).toBeNull();
    expect(screen.getByText(words).parentElement).toHaveFocus();
    expect(screen.getByRole("button", { name: "Void invoice" })).toBeInTheDocument();
    // asked again, it takes the eye again (it may have scrolled off a phone)
    screen.getByPlaceholderText(/add any notes/i).focus();
    await press("Save changes");
    await waitFor(() => expect(screen.getByText(words).parentElement).toHaveFocus());
    expect(updateMutate).not.toHaveBeenCalled();
  });

  it("W-3773: a business that takes orders: the last product comes off on the order, one link away", async () => {
    mockLed = false;
    previewMutate.mockImplementation((_d, o) => o.onSuccess(refused("ORDER_EDIT_EMPTIES_INVOICE")));
    renderWithProviders(<EditInvoicePage />);
    await user().type(screen.getByPlaceholderText(/add any notes/i), "gate code 4");
    await removeFirst();
    await press("Save changes");
    await screen.findByText("This is the only product on this invoice. Take it off on the order.");
    expect(screen.getByRole("link", { name: "Edit on order" })).toHaveAttribute(
      "href",
      "/orders/o1?edit=invoice&invoice=INV-x",
    );
    expect(screen.getByPlaceholderText(/add any notes/i)).toHaveValue("gate code 4");
  });

  it("W-3773: one of a split order's drafts: void first, no link to an order that refuses it", async () => {
    mockLed = false;
    mockInvoice = invoice({ invoiceGroupId: "g1" });
    previewMutate.mockImplementation((_d, o) => o.onSuccess(refused("ORDER_EDIT_EMPTIES_INVOICE")));
    renderWithProviders(<EditInvoicePage />);
    await removeFirst();
    await press("Save changes");
    await screen.findByText(ONLY);
    expect(screen.queryByRole("link", { name: "Edit on order" })).toBeNull();
  });

  it("thrown at the save, the emptied refusal shows the same notice", async () => {
    previewMutate.mockImplementation((_d, o) => o.onSuccess(preview()));
    renderWithProviders(<EditInvoicePage />);
    await setQty("4");
    await press("Save changes");
    await press("Save both");
    act(() => updateMutate.mock.calls[0][1].onError(refusal("ORDER_EDIT_EMPTIES_INVOICE", 409)));
    expect(screen.getByText(ONLY)).toBeInTheDocument();
    expect(screen.queryByTestId("issued-edit-review")).toBeNull();
    expect(toast).not.toHaveBeenCalled();
    expect(isIssuedEditLocalRefusal(refusal("ORDER_EDIT_EMPTIES_INVOICE"))).toBe(true);
  });

  const APART =
    "A product you added needs a separate invoice. Take it off here, then add it on a new invoice.";
  it.each<[string, () => void]>([
    [
      "answered",
      () =>
        previewMutate.mockImplementation((_d, o) =>
          o.onSuccess(refused("INVOICE_LINE_NEEDS_OWN_INVOICE")),
        ),
    ],
    [
      "thrown",
      () =>
        previewMutate.mockImplementation((_d, o) =>
          o.onError(refusal("INVOICE_LINE_NEEDS_OWN_INVOICE", 409)),
        ),
    ],
  ])("a product needing its own invoice, %s: its sentence on the form", async (_n, arrange) => {
    arrange();
    renderWithProviders(<EditInvoicePage />);
    await setQty("4");
    await press("Save changes");
    expect(screen.getByRole("alert")).toHaveTextContent(APART);
    expect(screen.queryByTestId("issued-edit-review")).toBeNull();
    expect(toast).not.toHaveBeenCalled();
  });

  it("W-2860: on a deliver-later draft the last product leads to Void, which cancels the sale and says so", async () => {
    mockInvoice = invoice({ issueSaleOffered: true, deliverLater: true, voidCancelsSale: true });
    renderWithProviders(<EditInvoicePage />);
    await removeFirst();
    expect(
      screen.getByText(
        "This is the only product on this invoice. To cancel the sale, void this invoice: the goods go back in stock.",
      ),
    ).toBeInTheDocument();
    await press("Void invoice");
    expect(await screen.findByRole("dialog")).toHaveTextContent(
      "The sale is cancelled too, and the goods go back in stock.",
    );
  });

  it("W-2860: the box promised a cancel but the server kept the sale: the message says so, as on the invoice", async () => {
    mockInvoice = invoice({ issueSaleOffered: true, deliverLater: true, voidCancelsSale: true });
    voidMutate.mockImplementation((_d, o) => o.onSuccess({ saleNotCancelled: true }));
    renderWithProviders(<EditInvoicePage />);
    await removeFirst();
    await press("Void invoice");
    await user().type(screen.getByLabelText(/why are you voiding/i), "entered twice");
    await user().click(screen.getAllByRole("button", { name: /void invoice/i }).at(-1)!);
    expect(toast).toHaveBeenCalledTimes(1);
    expect(toast).toHaveBeenCalledWith({
      title: "Invoice voided",
      description:
        "The sale was not cancelled and its goods are still out. To cancel it, open its order.",
      variant: "warning",
    });
  });

  it("holds the form while the check runs, so typing is not lost", () => {
    mockChecking = true;
    renderWithProviders(<EditInvoicePage />);
    expect(screen.getByLabelText("Qty").closest("[inert]")).not.toBeNull();
  });

  it("after Void from the emptied notice, goes to the order", async () => {
    voidMutate.mockImplementation((_d, o) => o.onSuccess());
    renderWithProviders(<EditInvoicePage />);
    await removeFirst();
    await press("Void invoice");
    await user().type(screen.getByLabelText(/why are you voiding/i), "entered twice");
    await user().click(screen.getAllByRole("button", { name: /void invoice/i }).at(-1)!);
    expect(push).toHaveBeenCalledWith("/orders/o1");
  });

  it.each([
    "INVOICE_SALE_LINE_REFUSED",
    "INVOICE_SALE_DETAIL_REFUSED",
    "INVOICE_LINES_NOT_ALLOWED",
  ])("%s: the server's sentence, at the check and at the save", async (code) => {
    previewMutate.mockImplementationOnce((_d, o) => o.onError(refusal(code)));
    previewMutate.mockImplementation((_d, o) => o.onSuccess(preview()));
    renderWithProviders(<EditInvoicePage />);
    await setQty("4");
    await press("Save changes");
    expect(toast).toHaveBeenLastCalledWith(
      expect.objectContaining({ description: "Server says: Delivery fee." }),
    );
    await press("Save changes");
    await press("Save both");
    toast.mockClear();
    act(() => updateMutate.mock.calls[0][1].onError(refusal(code)));
    expect(toast).toHaveBeenLastCalledWith(
      expect.objectContaining({ description: "Server says: Delivery fee." }),
    );
    // the app-wide toast stays off, so one sentence shows
    expect(isIssuedEditLocalRefusal(refusal(code))).toBe(true);
  });

  it.each([
    [
      1,
      "This is the only product on this invoice. Void this invoice, then take it off on the order.",
    ],
    [
      2,
      "These are the only products on this invoice. Void this invoice, then take them off on the order.",
    ],
  ])(
    "%s product(s) all taken off: says the way out, holds Save, asks nothing",
    async (n, words) => {
      mockInvoice = invoice({
        items: [gum, { ...gum, id: "li-2", orderItemId: "oi-2" }].slice(0, n),
      });
      renderWithProviders(<EditInvoicePage />);
      for (let i = 0; i < n; i++)
        await user().click(screen.getAllByRole("button", { name: "Remove line" })[0]);
      expect(screen.getByText(words)).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Save changes" })).toBeDisabled();
      expect(previewMutate).not.toHaveBeenCalled();
      expect(updateMutate).not.toHaveBeenCalled();
      await press("Void invoice");
      expect(screen.getByText(/will be marked as void/i)).toBeInTheDocument();
    },
  );

  it("any other code is told once, by the app-wide toast", async () => {
    previewMutate.mockImplementation((_d, o) => o.onError(refusal("SOMETHING_ELSE")));
    renderWithProviders(<EditInvoicePage />);
    await setQty("4");
    await press("Save changes");
    expect(toast).not.toHaveBeenCalled(); // the page adds nothing to the app's own message
    expect(isIssuedEditLocalRefusal(refusal("SOMETHING_ELSE"))).toBe(false);
  });
});

describe("pending mirror: lines not editable here", () => {
  it.each([
    ["the server says no", { linesEditableBeforeDelivery: false }],
    ["the flag is read only under EDIT_ORDER", { editAction: null }],
  ])("%s: lines read-only, the sentence and order link, details still save", async (_n, extra) => {
    mockInvoice = invoice(extra);
    renderWithProviders(<EditInvoicePage />);
    expect(
      screen.getByText(/items can't be changed here before delivery\. change them on the order\./i),
    ).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Open order #1042" })).toHaveAttribute(
      "href",
      "/orders/o1",
    );
    expect(screen.getByLabelText("Qty")).toBeDisabled();
    expect(screen.getByLabelText("Unit price")).toBeDisabled();
    expect(screen.getByRole("button", { name: /add line item/i })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Remove line" })).toBeDisabled();

    await user().type(screen.getByPlaceholderText(/add any notes/i), "call first");
    await press("Save changes");
    const body = updateMutate.mock.calls[0][0];
    expect(body).toMatchObject({ notes: "call first", expectedUpdatedAt: invoice().updatedAt });
    for (const key of ["items", "discount", "shippingFee", "issueDate"])
      expect(body).not.toHaveProperty(key);
  });
});

describe("saved draft (W-2672): the hidden order is a draft too", () => {
  const draft = (extra: Record<string, unknown> = {}) =>
    invoice({ order: { status: "DRAFT", orderNumber: "1042" }, ...extra });
  beforeEach(() => {
    mockInvoice = draft();
  });

  it("saves at once with the opened revision: no review, and no words about an order", async () => {
    renderWithProviders(<EditInvoicePage />);
    await setQty("4");
    await press("Save changes");

    expect(previewMutate).not.toHaveBeenCalled();
    const [body, options] = updateMutate.mock.calls[0];
    expect(body).toMatchObject({ expectedOrderRevisionNumber: 7 });
    expect(body.items[0]).toMatchObject({ qty: 4 });
    act(() => options.onSuccess({ status: "DRAFT" }));
    expect(toast).toHaveBeenCalledWith({
      title: "Invoice updated",
      description: "Draft invoice has been saved.",
      variant: "success",
    });
    await waitFor(() => expect(push).toHaveBeenCalledWith("/invoices/inv-1"));
  });

  // #5865 words an issued save ("Saved.", credit moved, stock, Undo); a draft keeps one plain sentence
  it("a lowered line saves at once; the answer's credit and status add no words and no Undo", async () => {
    renderWithProviders(<EditInvoicePage />);
    await setQty("2");
    await press("Save changes");

    expect(previewMutate).not.toHaveBeenCalled();
    expect(updateMutate).toHaveBeenCalledTimes(1);
    act(() =>
      updateMutate.mock.calls[0][1].onSuccess({
        status: "DRAFT",
        orderRevisionNumber: 8,
        invoicesRestated: [{ invoiceNumber: "INV-x", creditReturned: 5, balanceDue: 0 }],
      }),
    );
    expect(toast.mock.calls).toEqual([
      [
        {
          title: "Invoice updated",
          description: "Draft invoice has been saved.",
          variant: "success",
        },
      ],
    ]);
  });

  it("issued meanwhile: the stale notice with Reload, no toast", async () => {
    renderWithProviders(<EditInvoicePage />);
    await setQty("4");
    await press("Save changes");
    act(() => updateMutate.mock.calls[0][1].onError(refusal("ORDER_CHANGED_DURING_EDIT", 409)));
    expect(screen.getByTestId("invoice-stale-notice")).toBeInTheDocument();
    expect(toast).not.toHaveBeenCalled();
  });

  it("issued by someone else while open: the press shows Reload and saves nothing", async () => {
    const { rerender } = renderWithProviders(<EditInvoicePage />);
    mockInvoice = draft({ status: "SENT", issuedEditOn: true, editAction: "EDIT" });
    rerender(<EditInvoicePage />);
    await setQty("4");
    await press("Save changes"); // a sent sale saves quietly (W-2602): the one press that could store

    expect(screen.getByTestId("invoice-stale-notice")).toBeInTheDocument();
    expect(updateMutate).not.toHaveBeenCalled();
    expect(previewMutate).not.toHaveBeenCalled();
  });

  it("every row taken off: asks for a line, no void notice, nothing sent", async () => {
    renderWithProviders(<EditInvoicePage />);
    await user().click(screen.getByRole("button", { name: "Remove line" }));
    await press("Save changes");
    expect(screen.getByText("Add at least one line item.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Void invoice" })).toBeNull();
    expect(previewMutate).not.toHaveBeenCalled();
    expect(updateMutate).not.toHaveBeenCalled();
  });

  it("the locked date says draft, not delivery; the discount and the shipping are open", () => {
    renderWithProviders(<EditInvoicePage />);
    expect(screen.getByText(/issue date can't be changed on a draft/i)).toBeVisible();
    for (const name of [/invoice discount/i, /shipping fee/i])
      expect(screen.getByLabelText(name)).toBeEnabled();
    expect(screen.queryByText(/until the order is/i)).toBeNull();
  });
});
