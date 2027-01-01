import * as React from "react";
import { screen, fireEvent, renderWithProviders } from "@/test-utils/render";
import ExpensesPage from "./page";

/**
 * W-2214 B. /vendor-bills?supplier=<id> shows one supplier's bills: the list read and the tile read both
 * pass the supplier, a removable chip names it, and removing it clears the URL param.
 */

let mockQuery = "supplier=sup-1";
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  usePathname: () => "/vendor-bills",
  useSearchParams: () => new URLSearchParams(mockQuery),
}));
jest.mock("@/lib/page-title-context", () => ({
  usePageTitle: () => ({ setTitle: jest.fn() }),
}));
// W-2855: the business's column choice has its own spec (page.columns.test.tsx); here every column shows at once.
jest.mock("@/lib/hooks/useBusinessColumns", () => ({
  useBusinessColumns: () => ({ show: () => true, loading: false, picker: null }),
}));
jest.mock("@/lib/api-client", () => ({
  apiClient: { get: jest.fn().mockResolvedValue({ data: {} }), post: jest.fn() },
}));
jest.mock("@/components/ScanInvoiceModal", () => ({ ScanInvoiceModal: () => null }));

const mockUseBills = jest.fn();
jest.mock("@/lib/api/vendor-bills", () => ({
  ...jest.requireActual("@/lib/api/vendor-bills"),
  useVendorBills: (...a: unknown[]) => mockUseBills(...a),
  useCreateVendorBill: () => ({ mutateAsync: jest.fn(), isPending: false }),
  useBulkDeleteVendorBills: () => ({ mutateAsync: jest.fn(), isPending: false }),
}));
jest.mock("@/lib/api/inventory", () => ({
  ...jest.requireActual("@/lib/api/inventory"),
  useSuppliers: () => ({
    data: [
      { id: "sup-1", name: "Acme Supply" },
      { id: "sup-2", name: "Beta Wholesale" },
    ],
  }),
  usePurchaseOrders: () => ({ data: { data: [] } }),
}));

describe("Supplier bills: one supplier's bills (W-2214 B)", () => {
  beforeEach(() => {
    mockQuery = "supplier=sup-1";
    window.history.replaceState({}, "", "/vendor-bills?supplier=sup-1");
    mockUseBills.mockReset();
    const answer = {
      data: { data: [], meta: { total: 0, page: 1, limit: 20, totalPages: 1 } },
      isLoading: false,
      isError: false,
    };
    mockUseBills.mockImplementation(() => answer);
  });

  it("?supplier=X filters the list and the tile read and shows a removable chip", () => {
    renderWithProviders(<ExpensesPage />);
    const calls = mockUseBills.mock.calls.map(
      (c) => c[0] as { supplierId?: string; limit?: number },
    );
    expect(calls.filter((p) => p?.limit === 20).every((p) => p.supplierId === "sup-1")).toBe(true);
    expect(calls.some((p) => p?.limit === 20)).toBe(true);
    // Another tab's own unfiltered read (expense bill picker) also uses limit 999; the tiles' read is the filtered one.
    expect(calls.some((p) => p?.limit === 999 && p.supplierId === "sup-1")).toBe(true);
    expect(
      screen.getByText("Acme Supply", { selector: "[data-supplier-chip] *" }),
    ).toBeInTheDocument();

    const pushState = jest.spyOn(window.history, "pushState");
    fireEvent.click(screen.getByRole("button", { name: "Remove supplier filter" }));
    expect(pushState).toHaveBeenCalledWith(null, "", "/vendor-bills"); // null, or Next does not hear of it
    pushState.mockRestore();
  });

  it("an unknown supplier id shows the empty state, not a crash", () => {
    mockQuery = "supplier=nope";
    renderWithProviders(<ExpensesPage />);
    expect(screen.getByText("No matching bills")).toBeInTheDocument();
    expect(screen.getByText("Unknown supplier")).toBeInTheDocument();
  });
});
