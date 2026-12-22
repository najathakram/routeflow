import * as React from "react";
import userEvent from "@testing-library/user-event";
import { renderWithProviders, screen, waitFor } from "@/test-utils/render";
import EditInvoicePage from "./page";

/** W-2602: a plain change on a sent sale saves on the first press; anything else still shows "What changes". */
let mockInvoice: Record<string, unknown>;
let mockFresh: Record<string, unknown> | undefined;
const updateMutate = jest.fn();
const previewMutate = jest.fn();
const toast = jest.fn();

jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "inv-1" }),
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), back: jest.fn() }),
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
    isError: false,
    refetch: async () => {
      if (mockFresh) mockInvoice = mockFresh;
      return { data: mockInvoice, isError: false };
    },
  }),
  useUpdateInvoice: () => ({ mutate: updateMutate, isPending: false }),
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
  useProducts: () => ({ data: { data: [{ id: "p-mint", name: "Mint", pricePerUnit: 3 }] } }),
}));
jest.mock("@/lib/api-client", () => ({ apiClient: { get: jest.fn(), post: jest.fn() } }));
jest.mock("@/components/InlineCreateProductModal", () => ({
  InlineCreateProductModal: () => null,
}));
jest.mock("@/components/BarcodeScannerButton", () => ({ BarcodeScannerButton: () => null }));

const line = {
  id: "li-1",
  orderItemId: "oi-1",
  productId: "p-gum",
  description: "Gum",
  qty: 4,
  unitPrice: 10,
  taxRate: 0.1,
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
  items: [line],
  payments: [],
  ...extra,
});
const answer = (extra: object = {}) => ({
  route: "in_place",
  wouldRefuse: null,
  retryable: false,
  statusAfter: "SENT",
  totalAfter: 55,
  subtotalAfter: 50,
  taxAfter: 5,
  taxDifference: 1,
  balanceAfter: 55,
  stock: [{ productId: "p-gum", pieces: -2 }],
  ...extra,
});
const preview = (extra: object = {}, kept: object = {}, cuts: unknown[] = []) => ({
  route: "in_place",
  statusBefore: "SENT",
  statusAfter: "SENT",
  wouldRefuse: null,
  refusal: null,
  creditedBefore: 0,
  stockOwner: "order",
  stockEffect: [],
  resyncs: {},
  totalBefore: 44,
  totalAfter: 55,
  taxBefore: 4,
  taxAfter: 5,
  taxDifference: 1,
  paid: 0,
  balanceAfter: 55,
  excess: 0,
  saleEdit: {
    shippedCuts: cuts,
    byAnswer: { KEPT: answer(kept), CAME_BACK: answer(kept) },
  },
  ...extra,
});
const answers = (p: unknown) => previewMutate.mockImplementation((_d, o) => o.onSuccess(p));
const reviewStep = () => screen.queryByRole("heading", { name: "What changes" });
const press = async (qty: string) => {
  const user = userEvent.setup();
  await user.clear(screen.getByLabelText("Qty"));
  await user.type(screen.getByLabelText("Qty"), qty);
  await user.click(screen.getByRole("button", { name: /review changes/i }));
  return user;
};
const said = () => toast.mock.calls.at(-1)?.[0].description;

beforeEach(() => {
  [updateMutate, previewMutate, toast].forEach((m) => m.mockReset());
  mockInvoice = invoice();
  mockFresh = undefined;
});

describe("W-2602 quiet save", () => {
  it("raising a quantity saves once, with no What changes step", async () => {
    answers(preview());
    renderWithProviders(<EditInvoicePage />);
    await press("6");
    expect(updateMutate).toHaveBeenCalledTimes(1);
    expect(updateMutate.mock.calls[0][0].items[0]).toMatchObject({ qty: 6 });
    expect(reviewStep()).toBeNull();
    expect(screen.getByRole("button", { name: /review changes/i })).toBeDisabled();
  });

  it("the toast says what left stock, and no status that didn't change", async () => {
    answers(preview());
    updateMutate.mockImplementation((_d, o) => o.onSuccess({ status: "SENT" }));
    renderWithProviders(<EditInvoicePage />);
    await press("6");
    expect(said()).toBe("Saved. 2 pieces left stock.");
  });

  it("the toast says the status when it did change", async () => {
    answers(preview({}, { stock: [] }));
    updateMutate.mockImplementation((_d, o) => o.onSuccess({ status: "OVERDUE" }));
    renderWithProviders(<EditInvoicePage />);
    await press("6");
    expect(said()).toBe("Saved. The invoice is now overdue.");
  });

  it("lowering a delivered line shows the review and saves nothing", async () => {
    const cut = {
      orderItemId: "oi-1",
      description: "Gum",
      delivered: 4,
      qtyBefore: 4,
      qtyAfter: 2,
    };
    answers(preview({}, {}, [cut]));
    renderWithProviders(<EditInvoicePage />);
    await press("2");
    expect(reviewStep()).toBeInTheDocument();
    expect(updateMutate).not.toHaveBeenCalled();
  });

  it("the server's consent ask opens the review with Save at its figure", async () => {
    answers(preview());
    updateMutate.mockImplementation((_d, o) =>
      o.onError(
        {
          response: {
            status: 409,
            data: {
              code: "INVOICE_EDIT_REFUSED",
              reason: "TOTAL_NOT_FROM_LINES",
              storedTotal: 45,
              newTotal: 66.5,
              storedTax: 4,
              newTax: 6,
            },
          },
        },
        false,
      ),
    );
    renderWithProviders(<EditInvoicePage />);
    await press("6");
    expect(await screen.findByRole("button", { name: "Save at $66.50" })).toBeInTheDocument();
    expect(updateMutate).toHaveBeenCalledTimes(1);
  });

  it("a payment that lands between check and save: review again, one PATCH", async () => {
    answers(preview());
    updateMutate.mockImplementation((_d, o) =>
      o.onError({ response: { status: 409, data: { code: "INVOICE_STALE" } } }),
    );
    renderWithProviders(<EditInvoicePage />);
    mockFresh = invoice({
      updatedAt: "2026-12-02T00:00:00.000Z",
      payments: [{ id: "pay-1", amount: 5, status: "CONFIRMED", method: "CASH" }],
    });
    await press("6");
    expect(await screen.findByRole("heading", { name: "What changes" })).toBeInTheDocument();
    await waitFor(() => expect(previewMutate).toHaveBeenCalledTimes(2));
    expect(updateMutate).toHaveBeenCalledTimes(1);
  });

  it("a draft is never saved from the check", async () => {
    mockInvoice = invoice({ status: "DRAFT", editAction: undefined, issuedEditOn: false });
    renderWithProviders(<EditInvoicePage />);
    await userEvent.setup().click(screen.getByRole("button", { name: /save changes/i }));
    expect(previewMutate).not.toHaveBeenCalled();
    expect(updateMutate).toHaveBeenCalledTimes(1);
  });

  it("the footer taxes a line added here as the sale is billed", async () => {
    renderWithProviders(<EditInvoicePage />);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: /add line item/i }));
    await user.type(screen.getAllByPlaceholderText(/search for a product/i).at(-1)!, "Mint");
    await user.click(await screen.findByRole("button", { name: /^mint/i }));
    // 40 + 3 goods, 10% on both: the figure the review will show.
    expect(screen.getAllByText("$47.30").length).toBeGreaterThan(0);
  });

  it("an unreadable switch says nothing was saved once, never that it could not tell", async () => {
    answers(preview());
    updateMutate.mockImplementation((_d, o) =>
      o.onError({ response: { status: 503, data: { code: "INVOICE_SWITCH_UNREADABLE" } } }),
    );
    renderWithProviders(<EditInvoicePage />);
    await press("6");
    expect(await screen.findByRole("heading", { name: "What changes" })).toBeInTheDocument();
    expect(screen.queryByText(/couldn't tell if this was saved/i)).toBeNull();
    expect(toast).not.toHaveBeenCalled();
  });

  it("a preview refused for a reason the app already told adds no second message", async () => {
    previewMutate.mockImplementation((_d, o) =>
      o.onError({ response: { status: 409, data: { code: "SOMETHING_ELSE" } } }),
    );
    renderWithProviders(<EditInvoicePage />);
    await press("6");
    await waitFor(() => expect(screen.queryByText(/checking this invoice/i)).toBeNull());
    expect(toast).not.toHaveBeenCalled();
  });
});

describe("W-2634 a draft's free units stay with their product", () => {
  it("picking another product drops them", async () => {
    mockInvoice = invoice({
      status: "DRAFT",
      editAction: undefined,
      issuedEditOn: false,
      items: [{ ...line, promoFreeUnits: 2 }],
    });
    renderWithProviders(<EditInvoicePage />);
    const user = userEvent.setup();
    const field = screen.getByDisplayValue("Gum");
    await user.clear(field);
    await user.type(field, "Mint");
    await user.click(await screen.findByRole("button", { name: /^mint/i }));
    await user.click(screen.getByRole("button", { name: /save changes/i }));
    expect(updateMutate.mock.calls[0][0].items[0]).toMatchObject({ productId: "p-mint" });
    expect(updateMutate.mock.calls[0][0].items[0]).not.toHaveProperty("promoFreeUnits");
  });
});

describe("W-2602 a check that answers 200 with a refusal", () => {
  it.each(["ORDER_EDIT_EMPTIES_INVOICE", "INVOICE_LINE_NEEDS_OWN_INVOICE"])(
    "%s never saves quietly",
    async (code) => {
      answers(preview({ wouldRefuse: code }, { wouldRefuse: code }));
      renderWithProviders(<EditInvoicePage />);
      await press("6");
      expect(screen.getByTestId("issued-edit-review")).toBeInTheDocument();
      expect(updateMutate).not.toHaveBeenCalled();
    },
  );
});
