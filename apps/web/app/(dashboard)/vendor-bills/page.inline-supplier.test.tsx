import * as React from "react";
import { screen, within, fireEvent, waitFor, renderWithProviders } from "@/test-utils/render";
import ExpensesPage from "./page";

/**
 * #5315 OB-1 money-host pin: creating a supplier inside the real New supplier bill dialog never creates the
 * bill (mutation 0), calls createSupplier once and auto-selects the new supplier.
 */

jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  usePathname: () => "/vendor-bills",
  useSearchParams: () => new URLSearchParams("tab=inventory"),
}));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
jest.mock("@/lib/api-client", () => ({
  apiClient: { get: jest.fn().mockResolvedValue({ data: {} }), post: jest.fn() },
}));
jest.mock("@/components/ScanInvoiceModal", () => ({ ScanInvoiceModal: () => null }));

const mockCreateBill = jest.fn();
const mockCreateSupplier = jest.fn();
jest.mock("@/lib/api/vendor-bills", () => ({
  ...jest.requireActual("@/lib/api/vendor-bills"),
  useVendorBills: () => ({
    data: { data: [], meta: { total: 0, page: 1, limit: 20, totalPages: 1, needsMappingCount: 0 } },
    isLoading: false,
    isError: false,
  }),
  useCreateVendorBill: () => ({ mutate: mockCreateBill, isPending: false }),
  useBulkDeleteVendorBills: () => ({ mutateAsync: jest.fn(), isPending: false }),
}));
jest.mock("@/lib/api/suppliers", () => ({
  ...jest.requireActual("@/lib/api/suppliers"),
  useCreateSupplier: () => ({ mutate: mockCreateSupplier, isPending: false }),
}));
jest.mock("@/lib/api/inventory", () => ({
  ...jest.requireActual("@/lib/api/inventory"),
  useSuppliers: () => ({ data: [{ id: "s-new", name: "Acme Foods" }] }),
  usePurchaseOrders: () => ({ data: { data: [] } }),
  usePurchaseOrder: () => ({ data: undefined }),
}));

beforeEach(() => {
  jest.clearAllMocks();
  mockCreateSupplier.mockImplementation((_p, opts) =>
    opts?.onSuccess?.({ id: "s-new", name: "Acme Foods" }),
  );
});

describe("inline supplier inside New supplier bill (OB-1 money host)", () => {
  it("creates the supplier once, never the bill, and auto-selects it", async () => {
    renderWithProviders(<ExpensesPage />);
    fireEvent.click((await screen.findAllByRole("button", { name: "New bill" }))[0]);
    const dialog = await screen.findByRole("dialog", { name: /New supplier bill/ });
    fireEvent.click(within(dialog).getByTitle(/create a new supplier/i));
    const input = screen.getByPlaceholderText(/sysco foods/i);
    expect(dialog.contains(input)).toBe(true);
    fireEvent.change(input, { target: { value: "Acme Foods" } });
    expect(fireEvent.submit(input.closest("form") as HTMLFormElement)).toBe(false);
    expect(mockCreateSupplier).toHaveBeenCalledTimes(1);
    expect(mockCreateBill).toHaveBeenCalledTimes(0);
    // A leaked submit would reach the bill's own validate() and show these (an empty bill stops there, so the 0
    // creates above cannot tell on its own).
    expect(
      screen.queryAllByText(
        /Select a supplier\.|Due date is required\.|Add at least one line item\./,
      ),
    ).toHaveLength(0);
    await waitFor(() => expect(screen.queryByPlaceholderText(/sysco foods/i)).toBeNull());
    const supplier = within(dialog).getAllByRole("combobox")[0] as HTMLSelectElement;
    expect(supplier.value).toBe("s-new");
  });
});
