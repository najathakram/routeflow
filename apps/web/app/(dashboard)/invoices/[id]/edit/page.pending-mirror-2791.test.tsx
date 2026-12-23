import * as React from "react";
import { renderWithProviders, screen } from "@/test-utils/render";
import EditInvoicePage from "./page";

/**
 * #2791, revised by W-2593: the edit route opens the draft of an undelivered order instead of sending the person to
 * the order; `page.mirror.test.tsx` pins what may change there. This file pins that no draft is redirected.
 */

const replace = jest.fn();
const toastMock = jest.fn();
const updateMutate = jest.fn();
let mockInvoice: Record<string, unknown> | undefined;

jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: toastMock }),
}));
jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "inv-1" }),
  useRouter: () => ({ push: jest.fn(), replace, back: jest.fn() }),
}));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
jest.mock("@/lib/api/invoices", () => ({
  useInvoice: () => ({ data: mockInvoice, isLoading: false, isError: false }),
  useUpdateInvoice: () => ({ mutate: updateMutate, mutateAsync: updateMutate, isPending: false }),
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

const base = {
  id: "inv-1",
  invoiceNumber: "INV-0001",
  customerId: "c1",
  status: "DRAFT",
  orderId: "ord-9",
  order: { status: "PENDING", orderNumber: "1042" },
  issueDate: "2026-09-20T00:00:00.000Z",
  discount: 0,
  shippingFee: 0,
  items: [
    {
      id: "li-1",
      productId: "p1",
      description: "Widget",
      qty: 2,
      boxes: 0,
      pieces: 2,
      unitsPerBox: 1,
      unitPrice: 5,
      subtotal: 10,
    },
  ],
};

beforeEach(() => {
  jest.clearAllMocks();
});

describe("invoice edit page — pending-mirror draft (#2791)", () => {
  it("opens the form; no redirect, no toast (W-2593)", () => {
    mockInvoice = base;
    renderWithProviders(<EditInvoicePage />);

    expect(replace).not.toHaveBeenCalled();
    expect(toastMock).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: /save changes/i })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /open order #1042/i })).toHaveAttribute(
      "href",
      "/orders/ord-9",
    );
    expect(updateMutate).not.toHaveBeenCalled();
  });

  it("R3c: a PICKUP order is handed over, a ROUTE order delivered", () => {
    mockInvoice = { ...base, order: { ...base.order, fulfillPath: "PICKUP" } };
    const { unmount } = renderWithProviders(<EditInvoicePage />);
    expect(
      screen.getByText(/issue date can't be changed until the order is handed over/i),
    ).toBeInTheDocument();
    unmount();
    mockInvoice = { ...base, order: { ...base.order, fulfillPath: "ROUTE" } };
    renderWithProviders(<EditInvoicePage />);
    expect(
      screen.getByText(/issue date can't be changed until the order is delivered/i),
    ).toBeInTheDocument();
  });

  it.each(["DELIVERED", "PARTIALLY_DELIVERED"])(
    "does NOT redirect once the order is %s (edit form as before)",
    (orderStatus) => {
      mockInvoice = { ...base, order: { status: orderStatus, orderNumber: "1042" } };
      renderWithProviders(<EditInvoicePage />);
      expect(replace).not.toHaveBeenCalled();
      expect(screen.getByRole("button", { name: /save changes/i })).toBeInTheDocument();
    },
  );

  it("does NOT redirect a batch-linked draft", () => {
    mockInvoice = { ...base, deliveryBatchId: "b1" };
    renderWithProviders(<EditInvoicePage />);
    expect(replace).not.toHaveBeenCalled();
    expect(toastMock).not.toHaveBeenCalled();
  });

  it("does NOT redirect a manual (orderId null) draft", () => {
    mockInvoice = { ...base, orderId: null, order: undefined };
    renderWithProviders(<EditInvoicePage />);
    expect(replace).not.toHaveBeenCalled();
    expect(toastMock).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: /save changes/i })).toBeInTheDocument();
  });
});
