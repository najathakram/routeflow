import * as React from "react";
import { screen, within, fireEvent, waitFor, renderWithProviders } from "@/test-utils/render";
import VendorBillsPage from "./page";

/**
 * W-2214 PR A: the New supplier bill form takes the supplier's invoice no., sends it, and asks the
 * existing check-duplicate endpoint on blur so a duplicate shows before the lines are typed.
 */

jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  usePathname: () => "/vendor-bills",
  useSearchParams: () => new URLSearchParams("tab=inventory"),
}));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
const mockGet = jest.fn();
const mockPost = jest.fn();
jest.mock("@/lib/api-client", () => ({
  apiClient: { get: (...a: unknown[]) => mockGet(...a), post: (...a: unknown[]) => mockPost(...a) },
}));
jest.mock("@/components/ScanInvoiceModal", () => ({ ScanInvoiceModal: () => null }));
jest.mock("@/components/BarcodeScannerButton", () => ({ BarcodeScannerButton: () => null }));
jest.mock("@/lib/api/products", () => ({
  ...jest.requireActual("@/lib/api/products"),
  useProducts: () => ({
    data: {
      data: [{ id: "p1", name: "Acme Bag", unit: "piece", averageCost: "2.5", unitsPerBox: 1 }],
    },
  }),
}));

const mockCreateBill = jest.fn();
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
jest.mock("@/lib/api/inventory", () => ({
  ...jest.requireActual("@/lib/api/inventory"),
  useSuppliers: () => ({
    data: [
      { id: "s1", name: "Acme Supply" },
      { id: "s2", name: "Acme Wholesale" },
    ],
  }),
  usePurchaseOrders: () => ({ data: { data: [] } }),
  usePurchaseOrder: () => ({ data: undefined }),
}));

const DUPLICATE = {
  billId: "b9",
  billNumber: "BILL-2026-0042",
  status: "RECEIVED",
  resumable: false,
  totalOwed: 100,
  billDate: "2026-12-01",
  receivedDate: "2026-12-02",
  supplierName: "Acme Supply",
  itemCount: 2,
  matchedBy: "number",
  totalMatches: true,
};

beforeEach(() => {
  jest.clearAllMocks();
  mockGet.mockResolvedValue({ data: {} });
  mockPost.mockResolvedValue({ data: { duplicate: null } });
});

async function openDialog() {
  renderWithProviders(<VendorBillsPage />);
  fireEvent.click((await screen.findAllByRole("button", { name: "New bill" }))[0]);
  const dialog = await screen.findByRole("dialog", { name: /New supplier bill/ });
  const [supplier] = within(dialog).getAllByRole("combobox");
  fireEvent.change(supplier, { target: { value: "s1" } });
  return dialog;
}

describe("New supplier bill: supplier's invoice no. (W-2214 PR A)", () => {
  it("sends the supplier's invoice no. and pre-checks duplicates on blur", async () => {
    mockPost.mockResolvedValue({ data: { duplicate: DUPLICATE } });
    const dialog = await openDialog();
    const field = within(dialog).getByLabelText(/Supplier's invoice no\./);
    expect(within(dialog).getByText("The number printed on their invoice")).toBeInTheDocument();

    fireEvent.change(field, { target: { value: "INV-1001" } });
    fireEvent.blur(field);

    await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(1));
    expect(mockPost).toHaveBeenCalledWith("/vendor-bills/check-duplicate", {
      supplierId: "s1",
      supplierInvoiceNumber: "INV-1001",
    });
    // The banner names the number and the bill; "View existing bill" is the way out.
    const banner = await within(dialog).findByTestId("duplicate-banner");
    expect(banner).toHaveTextContent("INV-1001 is already recorded as BILL-2026-0042");
    expect(within(banner).getByRole("link", { name: /View existing bill/ })).toHaveAttribute(
      "href",
      "/vendor-bills/b9",
    );

    // Typing again clears the hint; the save carries the number.
    fireEvent.change(field, { target: { value: "INV-1002" } });
    expect(within(dialog).queryByTestId("duplicate-banner")).not.toBeInTheDocument();
    const [, due] = Array.from(dialog.querySelectorAll('input[type="date"]'));
    fireEvent.change(due, { target: { value: "2026-12-30" } });
    fireEvent.focus(within(dialog).getByPlaceholderText(/Search product/));
    fireEvent.mouseDown(await screen.findByRole("option", { name: /Acme Bag/ }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Create bill" }));
    expect(mockCreateBill.mock.calls[0][0]).toMatchObject({ supplierInvoiceNumber: "INV-1002" });
  });

  it("changing the supplier after a number was typed re-runs the duplicate check for the new supplier", async () => {
    const dialog = await openDialog();
    const field = within(dialog).getByLabelText(/Supplier's invoice no\./);
    fireEvent.change(field, { target: { value: "INV-1001" } });
    fireEvent.blur(field);
    await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(1));

    mockPost.mockResolvedValue({ data: { duplicate: DUPLICATE } });
    fireEvent.change(within(dialog).getAllByRole("combobox")[0], { target: { value: "s2" } });

    await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(2));
    expect(mockPost).toHaveBeenLastCalledWith("/vendor-bills/check-duplicate", {
      supplierId: "s2",
      supplierInvoiceNumber: "INV-1001",
    });
    expect(await within(dialog).findByTestId("duplicate-banner")).toBeInTheDocument();
  });

  it("a duplicate reply that arrives after the number was edited is ignored", async () => {
    let resolve!: (v: unknown) => void;
    mockPost.mockReturnValue(new Promise((r) => (resolve = r)));
    const dialog = await openDialog();
    const field = within(dialog).getByLabelText(/Supplier's invoice no\./);
    fireEvent.change(field, { target: { value: "INV-1001" } });
    fireEvent.blur(field);
    await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(1));
    fireEvent.change(field, { target: { value: "INV-1002" } });
    resolve({ data: { duplicate: DUPLICATE } });
    await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(1));
    await new Promise((r) => setTimeout(r, 20));
    expect(within(dialog).queryByTestId("duplicate-banner")).not.toBeInTheDocument();
  });

  it("an empty number is optional: nothing is checked and nothing is sent", async () => {
    const dialog = await openDialog();
    fireEvent.blur(within(dialog).getByLabelText(/Supplier's invoice no\./));
    expect(mockPost).not.toHaveBeenCalled();
  });
});
