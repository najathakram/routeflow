import * as React from "react";
import userEvent from "@testing-library/user-event";
import { act, renderWithProviders, screen } from "@/test-utils/render";
import EditInvoicePage from "./page";

/**
 * W-1757: a refused issued save (409 INVOICE_EDIT_REFUSED) used to drop the person back to the form with only a
 * transient toast, so the reason was gone before it could be read. Now the review stays, the reason sits in its
 * alert slot, Save is hidden and "Back to editing" is the one primary action. With no review yet the toast stays.
 */
let mockInvoice: Record<string, unknown>;
const updateMutate = jest.fn();
const previewMutate = jest.fn();
const toast = jest.fn();
const recheckMutate = jest.fn();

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
  useInvoice: () => ({ data: mockInvoice, isLoading: false, isError: false }),
  useUpdateInvoice: () => ({ mutate: updateMutate, mutateAsync: jest.fn(), isPending: false }),
}));
jest.mock("@/lib/api/invoice-issued-edit", () => ({
  useInvoiceEditPreview: () => ({
    mutate: previewMutate,
    mutateAsync: recheckMutate,
    isPending: false,
  }),
}));
jest.mock("../../../credit-notes/_components/CreditMemoForm", () => ({
  CreditMemoForm: ({ open, onClose }: { open: boolean; onClose: () => void }) =>
    open ? <button onClick={onClose}>close memo</button> : null,
  useCreditMemoModes: () => ({ products: true, amount: true }),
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

const invoice = () => ({
  id: "inv-1",
  invoiceNumber: "INV-x",
  customerId: "c1",
  status: "SENT",
  issueDate: "2026-12-06T14:32:10.000Z",
  updatedAt: "2026-12-06T15:00:00.000Z",
  discount: 0,
  shippingFee: 0,
  issuedEditOn: true,
  editAction: "EDIT",
  items: [{ id: "li-1", description: "Gum", qty: 2, unitPrice: 12, taxRate: 0, discount: 0 }],
});
const preview = () => ({
  route: "in_place",
  orderId: null,
  periodKey: null,
  stockOwner: "none",
  statusBefore: "SENT",
  statusAfter: "SENT",
  totalBefore: 24,
  totalAfter: 24.84,
  subtotalAfter: 24,
  taxBefore: 0,
  taxAfter: 0.84,
  taxDifference: 0.84,
  paid: 0,
  balanceAfter: 24.84,
  excess: 0,
  wouldRefuse: null,
  refusal: null,
  resyncs: { commission: false, ledger: false },
  stockEffect: [],
});
const refuseSave = (data: Record<string, unknown>) =>
  updateMutate.mockImplementation((_d, o) => o.onError({ response: { status: 409, data } }));
const openReview = async () => {
  previewMutate.mockImplementation((_dto, o) => o.onSuccess(preview()));
  renderWithProviders(<EditInvoicePage />);
  await userEvent.setup().click(screen.getByRole("button", { name: /review changes/i }));
};

describe("W-1757: a refused issued save keeps the review and says why", () => {
  beforeEach(() => {
    [updateMutate, previewMutate, toast].forEach((m) => m.mockReset());
    mockInvoice = invoice();
  });

  it("a 409 INVOICE_EDIT_REFUSED on Save keeps the review and shows the reason", async () => {
    refuseSave({ code: "INVOICE_EDIT_REFUSED", reason: "ISSUE_DATE", message: "SENTINEL" });
    await openReview();
    await userEvent.setup().click(screen.getByRole("button", { name: /save changes/i }));
    expect(screen.getByTestId("issued-edit-review")).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent(
      "The invoice date can't change on an issued invoice.",
    );
    expect(screen.queryByRole("button", { name: /save changes/i })).toBeNull();
    expect(screen.getByRole("button", { name: /back to editing/i })).toBeInTheDocument();
    expect(toast).not.toHaveBeenCalled();
    expect(document.body.textContent).not.toContain("SENTINEL");
  });

  it("a refused credit limit on Save keeps the review with the numbers", async () => {
    refuseSave({ code: "CREDIT_LIMIT_EXCEEDED", limit: 110, exposure: 130 });
    await openReview();
    await userEvent.setup().click(screen.getByRole("button", { name: /save changes/i }));
    expect(screen.getByTestId("issued-edit-review")).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("$130.00");
    expect(screen.getByRole("alert")).toHaveTextContent("$110.00");
    expect(screen.queryByRole("button", { name: /save changes/i })).toBeNull();
  });

  it("W-3638: with a payment waiting the page opens and saves; a cut below it says why", async () => {
    mockInvoice = { ...invoice(), payments: [{ id: "pay-1", amount: 24, status: "PENDING" }] };
    await openReview();
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: /save changes/i }));
    expect(updateMutate).toHaveBeenCalledTimes(1);

    await user.click(screen.getByRole("button", { name: /back to editing/i }));
    const refusal = { reason: "PENDING_PAYMENT" };
    previewMutate.mockImplementation((_dto, o) =>
      o.onSuccess({
        ...{ ...preview(), paid: 50, totalAfter: 40, excess: 10 }, // part paid: the server names no memo route
        ...{ wouldRefuse: refusal.reason, refusal },
      }),
    );
    await user.click(screen.getByRole("button", { name: /review changes/i }));
    expect(screen.getByRole("alert")).toHaveTextContent(
      "A payment is waiting to be confirmed. Confirm or remove it first, then edit.",
    );
    expect(screen.queryByRole("button", { name: /save changes|credit memo/i })).toBeNull();
    expect(screen.queryByText(/credit memo/i)).toBeNull();
  });

  it("Back to editing returns to the form with the input kept", async () => {
    refuseSave({ code: "INVOICE_EDIT_REFUSED", reason: "ISSUE_DATE" });
    await openReview();
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: /save changes/i }));
    await user.click(screen.getByRole("button", { name: /back to editing/i }));
    expect(screen.getByRole("button", { name: /review changes/i })).toBeInTheDocument();
  });

  it("W-2582: a failed check after the memo form says so in the review, with no save toast", async () => {
    mockInvoice = { ...invoice(), customer: { id: "c1", businessName: "acme" } };
    recheckMutate.mockRejectedValue({ response: { status: 500, data: {} } });
    previewMutate.mockImplementation((_dto, o) =>
      o.onSuccess({ ...preview(), wouldRefuse: "PAID" }),
    );
    renderWithProviders(<EditInvoicePage />);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: /review changes/i }));
    await user.click(screen.getByRole("button", { name: "Give credit memo" }));
    await user.click(screen.getByRole("button", { name: "close memo" }));
    expect(await screen.findByText("We couldn't check this just now.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Give credit memo" })).toBeNull();
    expect(toast).not.toHaveBeenCalled();
  });

  it("W-2583: a check that lands after Back to editing leaves the review closed", async () => {
    mockInvoice = { ...invoice(), customer: { id: "c1", businessName: "acme" } };
    let answer: (v: unknown) => void = () => undefined;
    recheckMutate.mockReturnValue(new Promise((done) => (answer = done)));
    previewMutate.mockImplementation((_dto, o) =>
      o.onSuccess({ ...preview(), wouldRefuse: "PAID" }),
    );
    renderWithProviders(<EditInvoicePage />);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: /review changes/i }));
    await user.click(screen.getByRole("button", { name: "Give credit memo" }));
    await user.click(screen.getByRole("button", { name: "close memo" }));
    await user.click(screen.getByRole("button", { name: "Back to editing" }));
    await act(async () => answer(preview()));
    expect(screen.queryByTestId("issued-edit-review")).toBeNull();
  });
});
