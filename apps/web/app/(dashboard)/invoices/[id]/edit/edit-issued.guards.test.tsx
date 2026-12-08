import * as React from "react";
import userEvent from "@testing-library/user-event";
import { renderWithProviders, screen } from "@/test-utils/render";
import EditInvoicePage from "./page";

/** IF-2.13: the editor opens an issued invoice, shows the server's "What changes" before any write, and saves from it. */
let mockInvoice: Record<string, unknown>;
const updateMutate = jest.fn();
const toast = jest.fn();
const push = jest.fn();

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
  useInvoice: () => ({ data: mockInvoice, isLoading: false, isError: false }),
  useUpdateInvoice: () => ({ mutate: updateMutate, mutateAsync: jest.fn(), isPending: false }),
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

const invoice = (extra: Record<string, unknown> = {}) => ({
  id: "inv-1",
  invoiceNumber: "INV-x",
  customerId: "c1",
  status: "PAID",
  issueDate: "2026-09-20T00:00:00.000Z",
  updatedAt: "2026-12-01T10:00:00.000Z",
  discount: 0,
  shippingFee: 0,
  issuedEditOn: true,
  editAction: "EDIT",
  items: [{ id: "li-1", description: "Gum", qty: 10, unitPrice: 10, taxRate: 0, discount: 0 }],
  ...extra,
});
const preview = (extra: Record<string, unknown> = {}) => ({
  route: "in_place",
  orderId: null,
  periodKey: null,
  stockOwner: "none",
  statusBefore: "PAID",
  statusAfter: "PARTIAL",
  totalBefore: 100,
  totalAfter: 130,
  subtotalAfter: 130,
  taxBefore: 0,
  taxAfter: 0,
  taxDifference: 0,
  paid: 100,
  balanceAfter: 30,
  excess: 0,
  resyncs: { commission: false, ledger: false },
  stockEffect: [],
  ...extra,
});

describe("IF-2.13 guard: DRAFT save unchanged", () => {
  beforeEach(() => {
    [updateMutate, toast, push].forEach((m) => m.mockReset());
    mockInvoice = invoice();
  });

  it("DRAFT save unchanged: a direct PATCH, today's toast", async () => {
    mockInvoice = invoice({ status: "DRAFT", issuedEditOn: false });
    renderWithProviders(<EditInvoicePage />);
    await userEvent.setup().click(screen.getByRole("button", { name: /save changes/i }));
    expect(updateMutate).toHaveBeenCalledTimes(1);
  });
});
