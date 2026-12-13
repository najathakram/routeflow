// Purchase orders tab of Supplier bills: purchase order screens follow the shared cost rule.
import * as React from "react";
import { screen, within, renderWithProviders } from "@/test-utils/render";
import ExpensesPage from "./page";

const mockReplace = jest.fn();
let mockSearch = "tab=inventory&fromPo=po1";
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: mockReplace }),
  usePathname: () => "/vendor-bills",
  useSearchParams: () => new URLSearchParams(mockSearch),
}));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
jest.mock("@/lib/api-client", () => ({
  apiClient: { get: jest.fn().mockResolvedValue({ data: {} }), post: jest.fn() },
}));
jest.mock("@/components/ScanInvoiceModal", () => ({ ScanInvoiceModal: () => null }));

let mockPo: unknown = null;
let mockPoList: Array<Record<string, unknown>> = [];
const mockMutate = jest.fn();
jest.mock("@/lib/api/vendor-bills", () => ({
  ...jest.requireActual("@/lib/api/vendor-bills"),
  useVendorBills: () => ({
    data: { data: [], meta: { total: 0, page: 1, limit: 20, totalPages: 1, needsMappingCount: 0 } },
    isLoading: false,
    isError: false,
  }),
  useCreateVendorBill: () => ({ mutate: mockMutate, isPending: false }),
  useBulkDeleteVendorBills: () => ({ mutateAsync: jest.fn(), isPending: false }),
}));
jest.mock("@/lib/api/inventory", () => ({
  ...jest.requireActual("@/lib/api/inventory"),
  useSuppliers: () => ({ data: [{ id: "s1", name: "Acme Supply" }] }),
  usePurchaseOrders: () => ({ data: { data: mockPoList } }),
  usePurchaseOrder: (id: string | null) => ({ data: id ? mockPo : undefined }),
}));

const row = (over: Record<string, unknown>) => ({
  id: "po1",
  poNumber: "PO-7",
  status: "SENT",
  createdAt: "2026-12-01T00:00:00.000Z",
  supplier: { id: "s1", name: "Acme Supply" },
  totalAmount: "240.00",
  items: [{ qtyOrdered: "24", unitCost: "10", totalCost: "240.00" }],
  ...over,
});

describe("Purchase orders tab follows the shared cost rule", () => {
  beforeEach(() => {
    mockSearch = "tab=pos";
  });

  it("a hidden order's total cell reads a dash, never $0.00", () => {
    mockPoList = [
      row({
        costVisible: false,
        totalAmount: null,
        items: [{ qtyOrdered: "24", unitCost: null, totalCost: null }],
      }),
    ];
    renderWithProviders(<ExpensesPage />);
    const cell = screen.getByText("PO-7").closest("tr")!.lastElementChild as HTMLElement;
    expect(within(cell).getByText("Cost hidden")).toBeInTheDocument();
    expect(cell.textContent).not.toMatch(/\$/);
  });

  it("costVisible absent or true: the total is unchanged, and a real zero stays $0.00", () => {
    mockPoList = [
      row({}),
      row({ id: "po2", poNumber: "PO-8", costVisible: true }),
      row({ id: "po3", poNumber: "PO-9", totalAmount: "0.00", items: [] }),
    ];
    renderWithProviders(<ExpensesPage />);
    const cellOf = (n: string) =>
      screen.getByText(n).closest("tr")!.lastElementChild as HTMLElement;
    expect(cellOf("PO-7")).toHaveTextContent("$240.00");
    expect(cellOf("PO-8")).toHaveTextContent("$240.00");
    expect(cellOf("PO-9")).toHaveTextContent("$0.00");
  });
});
