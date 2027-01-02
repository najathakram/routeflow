import * as React from "react";
import Link from "next/link";
import userEvent from "@testing-library/user-event";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { act, renderWithProviders, screen, waitFor } from "@/test-utils/render";
import { RecordKitProvider } from "@/components/record-kit/record-leave-guard";
import EditInvoicePage from "./page";

/** W-2602: a plain change on a sent sale saves on the first press; anything else still shows "What changes". */
let mockInvoice: Record<string, unknown>;
let mockFresh: Record<string, unknown> | undefined;
const updateMutate = jest.fn();
const previewMutate = jest.fn();
const toast = jest.fn();
let mockCustomer: Record<string, unknown> | undefined;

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
  useInvoiceEditPreview: () => {
    const [isPending, setPending] = jest
      .requireActual<typeof import("react")>("react")
      .useState(false);
    const mutate = (
      d: unknown,
      o: { onSuccess: (p: unknown) => void; onError: (e: unknown) => void },
    ) => {
      setPending(true);
      previewMutate(d, {
        onSuccess: (p: unknown) => (setPending(false), o.onSuccess(p)),
        onError: (e: unknown) => (setPending(false), o.onError(e)),
      });
    };
    return { mutate, isPending };
  },
}));
jest.mock("@/lib/api/customers", () => ({
  useCustomers: () => ({ data: undefined }),
  useCustomer: () => ({ data: mockCustomer, isLoading: false }),
  useCustomerPrices: () => ({ data: undefined, isLoading: false }),
}));
jest.mock("@/lib/api/products", () => ({
  useProductsByIds: () => ({ data: [] }),
  useProducts: () => ({
    data: {
      data: [
        { id: "p-mint", name: "Mint", pricePerUnit: 3 },
        { id: "p-gum", name: "Gum", pricePerUnit: 10 },
      ],
    },
  }),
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
  order: { status: "DELIVERED" },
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
  totalAfter: 66,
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
  totalAfter: 66,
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
  await user.click(screen.getByRole("button", { name: /save changes/i }));
  return user;
};
const said = () => toast.mock.calls.at(-1)?.[0].description;

beforeEach(() => {
  [updateMutate, previewMutate, toast].forEach((m) => m.mockReset());
  mockInvoice = invoice();
  mockFresh = undefined;
  mockCustomer = undefined;
});

describe("W-2602 quiet save", () => {
  it("raising a quantity saves once, with no What changes step", async () => {
    answers(preview());
    renderWithProviders(<EditInvoicePage />);
    await press("6");
    expect(updateMutate).toHaveBeenCalledTimes(1);
    expect(updateMutate.mock.calls[0][0].items[0]).toMatchObject({ qty: 6 });
    expect(reviewStep()).toBeNull();
    expect(screen.getByRole("button", { name: /save changes/i })).toBeDisabled();
  });

  it("W-3985: a new price on a line billed in single pieces: the page's tax is the save's, so no step", async () => {
    const levy = { trackedCategoryId: "cat", categoryTaxType: "EXCISE_PER_UNIT" };
    const rate = {
      categoryTaxRate: "0.1",
      categoryPriceIncludesTax: false,
      categoryTaxAmount: "2.4",
    };
    const singles = { qty: 24, unitPrice: 3.5, subtotal: 84, unitsPerBox: 1, packAtNewPrice: 4 };
    mockInvoice = invoice({ items: [{ ...line, ...levy, ...rate, ...singles, taxRate: 0 }] });
    answers(preview({}, { totalAfter: 91.2 })); // 81.60 and the tax of 9.60 the save stores
    renderWithProviders(<EditInvoicePage />);
    const user = userEvent.setup();
    await user.clear(screen.getByLabelText("Unit price"));
    await user.type(screen.getByLabelText("Unit price"), "3.4");
    await user.click(screen.getByRole("button", { name: /save changes/i }));
    expect(reviewStep()).toBeNull();
    expect(updateMutate).toHaveBeenCalledTimes(1);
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

  const charge = {
    id: "li-2",
    description: "Delivery charge",
    qty: 2,
    unitPrice: 5,
    taxRate: 0,
    discount: 0,
  };
  const withCharge = async (totalAfter: number, change: () => Promise<void>) => {
    mockInvoice = invoice({ items: [line, charge] });
    answers(preview({}, { totalAfter, stock: [] }));
    renderWithProviders(<EditInvoicePage />);
    await change();
    await userEvent.click(screen.getByRole("button", { name: /save changes/i }));
  };
  const retype = async (label: string, value: string) => {
    await userEvent.clear(screen.getAllByLabelText(label)[1]);
    await userEvent.type(screen.getAllByLabelText(label)[1], value);
  };

  it("taking a charge off shows the review and saves nothing", async () => {
    await withCharge(44, () =>
      userEvent.click(screen.getAllByRole("button", { name: "Remove line" })[1]),
    );
    expect(reviewStep()).toBeInTheDocument();
    expect(updateMutate).not.toHaveBeenCalled();
  });

  it("lowering a charge's quantity shows the review and saves nothing", async () => {
    await withCharge(49, () => retype("Qty", "1"));
    expect(reviewStep()).toBeInTheDocument();
    expect(updateMutate).not.toHaveBeenCalled();
  });

  it("a charge's new price saves quietly", async () => {
    await withCharge(52, () => retype("Unit price", "4"));
    expect(updateMutate).toHaveBeenCalledTimes(1);
    expect(reviewStep()).toBeNull();
  });

  it("W-3734: a confirmed order: the review says it goes back to Pending, the message that it changed", async () => {
    mockInvoice = invoice({ order: { status: "CONFIRMED", orderNumber: "1042" } });
    answers(preview({}, { orderBackToPending: true }));
    updateMutate.mockImplementation((_d, o) => o.onSuccess({ status: "SENT" }));
    renderWithProviders(<EditInvoicePage />);
    const user = await press("6");
    expect(screen.getByText("Order #1042 goes back to Pending.")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    expect(toast.mock.calls.at(-1)?.[0].title).toBe("Invoice updated. The order changed too.");
  });

  it("W-3164: only a product's words changed: saved at once, nothing is said of the order", async () => {
    answers(preview({}, { totalAfter: 44, stock: [] }));
    updateMutate.mockImplementation((_d, o) => o.onSuccess({ status: "SENT" }));
    renderWithProviders(<EditInvoicePage />);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Change the wording, Gum" }));
    await user.type(screen.getByLabelText("Wording, Gum"), ", mint");
    await user.click(screen.getByRole("button", { name: /save changes/i }));
    expect(reviewStep()).toBeNull();
    expect(updateMutate.mock.calls[0][0].items[0]).toMatchObject({ description: "Gum, mint" });
    expect(toast.mock.calls.at(-1)?.[0].title).toBe("Invoice updated");
  });

  it("W-3734: only the notes changed: nothing is said of the order", async () => {
    answers(preview({}, { totalAfter: 44, stock: [] }));
    updateMutate.mockImplementation((_d, o) => o.onSuccess({ status: "SENT" }));
    renderWithProviders(<EditInvoicePage />);
    const user = userEvent.setup();
    await user.type(screen.getByPlaceholderText(/add any notes/i), "Ring twice");
    await user.click(screen.getByRole("button", { name: /save changes/i }));
    expect(toast.mock.calls.at(-1)?.[0].title).toBe("Invoice updated");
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

  it("a connection lost during a quiet save says it couldn't tell, never Saved or Failed", async () => {
    answers(preview());
    updateMutate.mockImplementation((_d, o) => o.onError(new Error("Network Error")));
    renderWithProviders(<EditInvoicePage />);
    await press("6");
    expect(await screen.findByText(/couldn't tell if this was saved/i)).toBeInTheDocument();
    expect(toast).not.toHaveBeenCalled();
    expect(updateMutate).toHaveBeenCalledTimes(1);
  });

  it("when the press opens the review instead, focus is on What changes", async () => {
    mockInvoice = invoice({ order: { status: "CONFIRMED" } });
    answers(preview());
    renderWithProviders(<EditInvoicePage />);
    await press("6");
    expect(reviewStep()).toHaveFocus();
  });

  it("a draft is never saved from the check", async () => {
    mockInvoice = invoice({ status: "DRAFT", editAction: undefined, issuedEditOn: false });
    renderWithProviders(<EditInvoicePage />);
    await userEvent.setup().click(screen.getByRole("button", { name: /save changes/i }));
    expect(previewMutate).not.toHaveBeenCalled();
    expect(updateMutate).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["This invoice now has a discount of $10.00.", " This invoice now has a discount of $10.00."],
    [undefined, ""],
  ])("a saved draft says what the save answered: %s (W-3086)", async (notice, said) => {
    mockInvoice = invoice({ status: "DRAFT", editAction: undefined, issuedEditOn: false });
    updateMutate.mockImplementation((_d, o) => o.onSuccess({ ...mockInvoice, notice }));
    renderWithProviders(<EditInvoicePage />);
    await userEvent.setup().click(screen.getByRole("button", { name: /save changes/i }));
    expect(toast).toHaveBeenCalledWith(
      expect.objectContaining({ description: `Draft invoice has been saved.${said}` }),
    );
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

describe("W-2602 what keeps the review", () => {
  it("a footer that differs from the server's total (the business rate moved)", async () => {
    mockInvoice = invoice({ items: [{ ...line, qty: 10, taxRate: 0.08 }] });
    answers(preview({ totalAfter: 121 }, { totalAfter: 121 }));
    renderWithProviders(<EditInvoicePage />);
    const user = userEvent.setup();
    await user.clear(screen.getByLabelText("Qty"));
    await user.type(screen.getByLabelText("Qty"), "11");
    expect(screen.getAllByText("$118.80").length).toBeGreaterThan(0);
    await user.click(screen.getByRole("button", { name: /save changes/i }));
    expect(reviewStep()).toBeInTheDocument();
    expect(updateMutate).not.toHaveBeenCalled();
  });

  it.each(["CONFIRMED", "OUT_FOR_DELIVERY"])("an order that is %s", async (status) => {
    mockInvoice = invoice({ order: { status } });
    answers(preview());
    renderWithProviders(<EditInvoicePage />);
    await press("6");
    expect(reviewStep()).toBeInTheDocument();
    expect(updateMutate).not.toHaveBeenCalled();
  });

  it("a customer who became exempt after the invoice was taxed", async () => {
    mockInvoice = invoice({ taxAmount: 4 });
    mockCustomer = { id: "c1", businessName: "Acme", isTaxExempt: true };
    answers(preview({ totalAfter: 60 }, { totalAfter: 60 }));
    renderWithProviders(<EditInvoicePage />);
    await press("6");
    expect(reviewStep()).toBeInTheDocument();
    expect(updateMutate).not.toHaveBeenCalled();
  });

  it("a part-delivered order still saves at once", async () => {
    mockInvoice = invoice({ order: { status: "PARTIALLY_DELIVERED" } });
    answers(preview());
    renderWithProviders(<EditInvoicePage />);
    await press("6");
    expect(updateMutate).toHaveBeenCalledTimes(1);
  });

  it("Cancel is off while the check runs", async () => {
    renderWithProviders(<EditInvoicePage />);
    const cancel = () => screen.getByRole("link", { name: "Cancel" });
    expect(cancel()).not.toHaveAttribute("aria-disabled", "true");
    await press("6");
    expect(cancel()).toHaveAttribute("aria-disabled", "true");
  });

  it("a side link that asks Discard while the check runs: that press never saves", async () => {
    let answer: () => void = () => {};
    previewMutate.mockImplementation((_d, o) => (answer = () => o.onSuccess(preview())));
    const router = { push: jest.fn(), replace: jest.fn(), back: jest.fn(), prefetch: jest.fn() };
    renderWithProviders(
      <AppRouterContext.Provider value={router as never}>
        <RecordKitProvider>
          <Link href="/customers">Customers</Link>
          <EditInvoicePage />
        </RecordKitProvider>
      </AppRouterContext.Provider>,
    );
    const user = await press("6");
    act(() => {
      screen
        .getByRole("link", { name: "Customers" })
        .dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
    });
    await user.click(await screen.findByRole("button", { name: "Keep editing" }));
    act(() => answer());
    expect(reviewStep()).toBeInTheDocument();
    expect(updateMutate).not.toHaveBeenCalled();
  });
});

describe("W-2634 a draft's free units stay with their product", () => {
  it("typing and picking the same product keeps them", async () => {
    mockInvoice = invoice({
      status: "DRAFT",
      editAction: undefined,
      issuedEditOn: false,
      items: [{ ...line, qty: 12, promoFreeUnits: 2 }],
    });
    renderWithProviders(<EditInvoicePage />);
    const user = userEvent.setup();
    const field = screen.getByDisplayValue("Gum");
    await user.clear(field);
    await user.type(field, "Gum");
    await user.click(await screen.findByRole("button", { name: /^gum/i }));
    await user.click(screen.getByRole("button", { name: /save changes/i }));
    expect(updateMutate.mock.calls[0][0].items[0]).toMatchObject({
      productId: "p-gum",
      promoFreeUnits: 2,
    });
  });

  it("typing without picking keeps them, and the total", async () => {
    mockInvoice = invoice({
      status: "DRAFT",
      editAction: undefined,
      issuedEditOn: false,
      items: [{ ...line, qty: 12, unitPrice: 35, taxRate: 0, promoFreeUnits: 2 }],
    });
    renderWithProviders(<EditInvoicePage />);
    const user = userEvent.setup();
    await user.type(screen.getByDisplayValue("Gum"), " mint");
    expect(screen.getAllByText("$350.00").length).toBeGreaterThan(0);
    expect(screen.queryByText("$420.00")).toBeNull();
    await user.click(screen.getByRole("button", { name: /save changes/i }));
    expect(updateMutate.mock.calls[0][0].items[0]).toMatchObject({
      description: "Gum",
      promoFreeUnits: 2,
    });
  });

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

describe("W-2653 a charge added on a sent sale", () => {
  const add = async (price = "10") => {
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Add a charge" }));
    await user.type(screen.getByLabelText("Charge name"), "Delivery");
    await user.type(screen.getAllByLabelText("Unit price")[1], price);
    return user;
  };

  it("shows the review and saves nothing, though the totals agree", async () => {
    answers(preview({}, { totalAfter: 55, stock: [] }));
    renderWithProviders(<EditInvoicePage />);
    const user = await add();
    await user.click(screen.getByRole("button", { name: /save changes/i }));
    expect(reviewStep()).toBeInTheDocument();
    expect(updateMutate).not.toHaveBeenCalled();
  });

  it("the footer taxes a new charge like the rest of the sale", async () => {
    renderWithProviders(<EditInvoicePage />);
    await add();
    expect(screen.getAllByText("$55.00").length).toBeGreaterThan(0); // 44.00 + 10.00 + 10%
  });

  it("the footer taxes a new product line like the rest of the sale", async () => {
    renderWithProviders(<EditInvoicePage />);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: /add line item/i }));
    await user.type(screen.getAllByPlaceholderText("Search for a product").at(-1)!, "Mi");
    await user.click(await screen.findByText("Mint"));
    expect(screen.getAllByText("$47.30").length).toBeGreaterThan(0); // 44.00 + 3.00 + 10%
  });
});
