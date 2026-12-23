import * as React from "react";
import userEvent from "@testing-library/user-event";
import { screen, renderWithProviders } from "@/test-utils/render";
import ExpensesPage from "./page";

/**
 * W-1483 P4a-2 fix round 2: a bill the bulk delete skips with BILL_HAS_PO_CHARGES is its own bucket in the result toast,
 * never counted under "received/paid", and the toast says what to do.
 */
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  usePathname: () => "/vendor-bills",
  useSearchParams: () => new URLSearchParams(""),
}));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
// W-2855: the business's column choice has its own spec (page.columns.test.tsx); here every column shows at once.
jest.mock("@/lib/hooks/useBusinessColumns", () => ({
  useBusinessColumns: () => ({ show: () => true, loading: false, picker: null }),
}));
jest.mock("@/lib/api-client", () => ({
  apiClient: { get: jest.fn().mockResolvedValue({ data: {} }), post: jest.fn() },
}));
jest.mock("@/components/ScanInvoiceModal", () => ({ ScanInvoiceModal: () => null }));
const mockToast = jest.fn();
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: mockToast }),
}));
const mockBulkDelete = jest.fn();
jest.mock("@/lib/api/vendor-bills", () => ({
  ...jest.requireActual("@/lib/api/vendor-bills"),
  useVendorBills: () => ({
    data: {
      data: [bill("b-plain", "BILL-PLAIN"), bill("b-charged", "BILL-CHARGED")],
      meta: { total: 2, page: 1, limit: 20, totalPages: 1, needsMappingCount: 0 },
    },
    isLoading: false,
    isError: false,
  }),
  useCreateVendorBill: () => ({ mutateAsync: jest.fn(), isPending: false }),
  useBulkDeleteVendorBills: () => ({ mutateAsync: mockBulkDelete, isPending: false }),
}));
jest.mock("@/lib/api/inventory", () => ({
  ...jest.requireActual("@/lib/api/inventory"),
  useSuppliers: () => ({ data: { data: [] } }),
  usePurchaseOrders: () => ({ data: { data: [] } }),
}));

function bill(id: string, billNumber: string) {
  return {
    id,
    billNumber,
    supplierId: "sup-1",
    supplier: { id: "sup-1", name: "Acme Supply" },
    status: "DRAFT",
    billDate: "2026-01-05T00:00:00.000Z",
    dueDate: "2099-01-05T00:00:00.000Z",
    totalOwed: 30,
    totalPaid: 0,
    items: [{ id: "i1", productId: "p1" }],
    createdAt: "2026-01-05T00:00:00.000Z",
    updatedAt: "2026-01-05T00:00:00.000Z",
  };
}

describe("bulk delete result toast: a bill that backs PO charges", () => {
  beforeEach(() => {
    mockToast.mockClear();
    jest.spyOn(window, "confirm").mockReturnValue(true);
  });

  it("one deleted, one skipped with BILL_HAS_PO_CHARGES: its own bucket, with what to do", async () => {
    mockBulkDelete.mockResolvedValue({
      deleted: 1,
      skipped: [
        {
          id: "b-charged",
          billNumber: "BILL-CHARGED",
          reason: "raw server text",
          code: "BILL_HAS_PO_CHARGES",
        },
      ],
    });
    const user = userEvent.setup();
    renderWithProviders(<ExpensesPage />);
    for (const n of ["BILL-PLAIN", "BILL-CHARGED"]) {
      await user.click(screen.getAllByRole("checkbox", { name: `Select ${n}` })[0]);
    }
    await user.click(screen.getByRole("button", { name: "Delete" }));
    expect(mockToast).toHaveBeenCalledTimes(1);
    const arg = mockToast.mock.calls[0][0];
    expect(arg.title).toBe("1 bill(s) deleted, 1 skipped (backs PO charges)");
    expect(arg.title).not.toMatch(/received\/paid/);
    expect(arg.description).toMatch(/purchase order charges/i);
    expect(arg.description).toMatch(/void/i);
    expect(arg.description).not.toContain("raw server text");
  });
});
