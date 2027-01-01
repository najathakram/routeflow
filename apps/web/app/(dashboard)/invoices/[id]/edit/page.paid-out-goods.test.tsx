import * as React from "react";
import userEvent from "@testing-library/user-event";
import { renderWithProviders, screen } from "@/test-utils/render";
import EditInvoicePage from "./page";

/**
 * W-3415 T24: an invoice that bills paid-out credit only ever holds its pay-out lines. The edit page says so before the save,
 * and the message after it names the invoice made for what was added.
 */
let mockInvoice: Record<string, unknown>;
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
  useInvoice: () => ({ data: mockInvoice, isLoading: false, isError: false }),
  useUpdateInvoice: () => ({ mutate: updateMutate, mutateAsync: jest.fn(), isPending: false }),
}));
jest.mock("@/lib/api/invoice-issued-edit", () => ({
  useInvoiceEditPreview: () => ({
    mutate: previewMutate,
    mutateAsync: jest.fn(),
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
  feeForPaymentId: "paid-back:pay-1" as string | null,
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

const NOTICE =
  "This invoice bills credit that was paid out. What you add goes on its own invoice, so your sales stay right.";
const saves = () =>
  updateMutate.mockImplementation((_d, o) =>
    o.onSuccess({
      ...mockInvoice,
      goodsInvoice: { id: "i-91", invoiceNumber: "INV-91", total: 50 },
    }),
  );

describe("W-3415: editing an invoice that bills paid-out credit", () => {
  beforeEach(() => {
    [updateMutate, previewMutate, toast].forEach((m) => m.mockReset());
    mockInvoice = invoice();
  });

  it("T24 says it before the save, and names the new invoice after it", async () => {
    previewMutate.mockImplementation((_dto, o) => o.onSuccess(preview()));
    saves();
    renderWithProviders(<EditInvoicePage />);
    expect(screen.getByText(NOTICE)).toBeInTheDocument();
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: /review changes/i }));
    await user.click(screen.getByRole("button", { name: /save changes/i }));
    expect(toast).toHaveBeenCalledWith(
      expect.objectContaining({
        description: "Saved. INV-91 for $50.00 was created for what you added.",
      }),
    );
  });

  it("T24 a draft says it too", async () => {
    mockInvoice = { ...invoice(), status: "DRAFT" };
    saves();
    renderWithProviders(<EditInvoicePage />);
    expect(screen.getByText(NOTICE)).toBeInTheDocument();
    await userEvent.setup().click(screen.getByRole("button", { name: /save changes/i }));
    expect(toast).toHaveBeenCalledWith(
      expect.objectContaining({
        description:
          "Draft invoice has been saved. INV-91 for $50.00 was created for what you added.",
      }),
    );
  });

  describe("the invoice made for a shipping fee alone, which has no lines", () => {
    const only = (more: Record<string, unknown> = {}) => {
      mockInvoice = { ...invoice(), feeForPaymentId: null, shippingFee: 10, items: [], ...more };
      saves();
      renderWithProviders(<EditInvoicePage />);
      return userEvent.setup();
    };
    const NO_WORDS = "All line items must have a description.";
    const line = () => screen.getByRole("button", { name: "Remove line" });

    it("a draft saves without lines", async () => {
      const user = only({ status: "DRAFT" });
      await user.click(screen.getByRole("button", { name: /save changes/i }));
      expect(screen.queryByText(NO_WORDS)).toBeNull();
      const [sent] = updateMutate.mock.calls[0];
      expect(sent).toMatchObject({ id: "inv-1", shippingFee: 10 });
      expect(sent.items).toBeUndefined();
    });

    it("an issued one is checked and saved without lines", async () => {
      previewMutate.mockImplementation((_dto, o) => o.onSuccess(preview()));
      const user = only();
      await user.click(screen.getByRole("button", { name: /review changes/i }));
      expect(previewMutate.mock.calls[0][0].items).toBeUndefined();
      await user.click(screen.getByRole("button", { name: /save changes/i }));
      expect(updateMutate.mock.calls[0][0].items).toBeUndefined();
    });

    it("a blank row somebody started on, or added, still asks for its description", async () => {
      const user = only({ status: "DRAFT" });
      await user.click(screen.getByRole("button", { name: /add line item/i }));
      expect(screen.getAllByRole("button", { name: "Remove line" })).toHaveLength(2);
      await user.click(screen.getByRole("button", { name: /save changes/i }));
      expect(screen.getByText(NO_WORDS)).toBeInTheDocument();
      expect(updateMutate).not.toHaveBeenCalled();
    });

    it("the only line swapped for a blank row still asks for its description", async () => {
      const user = only({ status: "DRAFT", items: invoice().items });
      await user.click(screen.getByRole("button", { name: /add line item/i }));
      await user.click(screen.getAllByRole("button", { name: "Remove line" })[0]!);
      await user.click(screen.getByRole("button", { name: /save changes/i }));
      expect(screen.getByText(NO_WORDS)).toBeInTheDocument();
      expect(updateMutate).not.toHaveBeenCalled();
    });

    it("a sent sale with no lines is not saved without them", async () => {
      const user = only({ orderId: "o1", order: { status: "DELIVERED" } });
      await user.click(screen.getByRole("button", { name: /save changes/i }));
      expect(screen.getByText(/^Pick a product from the list/)).toBeInTheDocument();
      expect(previewMutate).not.toHaveBeenCalled();
      expect(updateMutate).not.toHaveBeenCalled();
    });

    it("an invoice with lines still sends them", async () => {
      const user = only({ status: "DRAFT", items: invoice().items });
      expect(line()).toBeInTheDocument();
      await user.click(screen.getByRole("button", { name: /save changes/i }));
      expect(updateMutate.mock.calls[0][0].items).toHaveLength(1);
    });
  });

  it.each([null, "pay-1"])(
    "an ordinary invoice or a returned-check fee's (%s) says nothing",
    (mark) => {
      mockInvoice = { ...invoice(), feeForPaymentId: mark };
      renderWithProviders(<EditInvoicePage />);
      expect(screen.queryByText(NOTICE)).toBeNull();
    },
  );
});
