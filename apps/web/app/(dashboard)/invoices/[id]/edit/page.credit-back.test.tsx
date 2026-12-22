import * as React from "react";
import userEvent from "@testing-library/user-event";
import { renderWithProviders, screen } from "@/test-utils/render";
import { readCreditBack } from "@/lib/credit-back";
import EditInvoicePage from "./page";

/** W-2603: the save remembers which advances the customer had BEFORE it, so only its own credit is offered back. */
let mockMay = true;
let mockRows = [{ id: "old" }];
const mockAdvances = jest.fn((_id: string) => ({
  data: mockRows,
  isFetchedAfterMount: true,
  refetch: mockRefetch,
}));
const mockRefetch = jest.fn();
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
  useInvoiceEditPreview: () => ({ mutate: previewMutate, isPending: false }),
}));
jest.mock("@/lib/api/customers", () => ({
  useCustomers: () => ({ data: undefined }),
  useCustomer: () => ({ data: undefined, isLoading: false }),
  useCustomerPrices: () => ({ data: undefined, isLoading: false }),
  useCustomerAdvancePayments: (id: string) => mockAdvances(id),
}));
jest.mock("@/lib/api/refunds", () => ({ useMayRefundMoney: () => mockMay }));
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
const save = async (creditCreated?: number) => {
  previewMutate.mockImplementation((_dto, o) => o.onSuccess(preview()));
  updateMutate.mockImplementation((_d, o) => {
    mockRows = [{ id: "old" }, { id: "new" }]; // the list moves on after the save
    o.onSuccess({ status: "PAID", invoicesRestated: [{ creditCreated }] });
  });
  renderWithProviders(<EditInvoicePage />);
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: /review changes/i }));
  await user.click(screen.getByRole("button", { name: /save changes/i }));
};

describe("W-2603: the edit page remembers the advances from before the save", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    sessionStorage.clear();
    mockMay = true;
    mockRows = [{ id: "old" }];
    mockInvoice = invoice();
  });

  it("remembers the ids from before the save and the credit it made", async () => {
    await save(30);
    expect(mockAdvances).toHaveBeenCalledWith("c1");
    expect(readCreditBack("inv-1")).toEqual({ customerId: "c1", before: ["old"], amount: 30 });
  });

  it("remembers nothing when the save made no credit", async () => {
    await save(undefined);
    expect(readCreditBack("inv-1")).toBeNull();
  });

  it("never reads the advances without the refund right", async () => {
    mockMay = false;
    await save(30);
    expect(mockAdvances).not.toHaveBeenCalled();
    expect(readCreditBack("inv-1")).toBeNull();
  });
});
