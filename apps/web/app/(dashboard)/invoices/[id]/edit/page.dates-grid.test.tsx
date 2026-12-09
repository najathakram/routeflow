import * as React from "react";
import { renderWithProviders, screen } from "@/test-utils/render";
import EditInvoicePage from "./page";

const updateMutate = jest.fn();
let mockInvoice: Record<string, unknown> | undefined;
const useProductsMock = jest.fn((_args?: unknown) => ({ data: undefined }));

jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "inv-1" }),
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), back: jest.fn() }),
}));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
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
  useProducts: (a: unknown) => useProductsMock(a),
}));
jest.mock("@/lib/api-client", () => ({ apiClient: { get: jest.fn(), post: jest.fn() } }));
jest.mock("@/components/InlineCreateProductModal", () => ({
  InlineCreateProductModal: () => null,
}));
jest.mock("@/components/BarcodeScannerButton", () => ({ BarcodeScannerButton: () => null }));

const line = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  productId: "p1",
  description: `Item ${id}`,
  qty: 4,
  boxes: null,
  pieces: null,
  unitsPerBox: null,
  unitPrice: 24,
  discount: 0,
  taxRate: 0,
  subtotal: 96,
  ...over,
});
const draft = (items: unknown[], over: Record<string, unknown> = {}) => ({
  id: "inv-1",
  invoiceNumber: "INV-0001",
  customerId: "c1",
  status: "DRAFT",
  issueDate: "2026-09-20T00:00:00.000Z",
  dueDate: "2026-10-20T00:00:00.000Z",
  discount: 0,
  shippingFee: 0,
  items,
  ...over,
});

beforeEach(() => {
  jest.clearAllMocks();
  mockInvoice = draft([line("li-1"), line("li-2")]);
});

describe("W-1870 r2 invoice edit: dates at 390", () => {
  it("the dates grid is two columns below sm and three from sm", () => {
    renderWithProviders(<EditInvoicePage />);
    const grid = screen.getByText("Issue date").closest(".grid")!;
    const c = grid.className.split(/\s+/);
    expect(c).toContain("grid-cols-2");
    expect(c).toContain("sm:grid-cols-3");
    expect(c).not.toContain("grid-cols-3");
  });

  it("Payment terms spans the second row below sm and sits last", () => {
    renderWithProviders(<EditInvoicePage />);
    const cell = screen.getByText("Payment terms").parentElement!;
    const c = cell.className.split(/\s+/);
    expect(c).toEqual(
      expect.arrayContaining(["col-span-2", "order-last", "sm:order-none", "sm:col-span-1"]),
    );
  });
});
