import * as React from "react";
import { screen, within, fireEvent, renderWithProviders } from "@/test-utils/render";
import ExpensesPage from "./page";

/**
 * W-2135 PR-A: a boxed product picked on the New supplier bill sends its case size and case cost, so 8 boxes
 * at 41.25 are 40 pieces at 8.25 and never 8 pieces at 41.25 (the 19.73 average).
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
jest.mock("@/components/BarcodeScannerButton", () => ({ BarcodeScannerButton: () => null }));

const PRODUCTS = [
  { id: "p5", name: "Acme Cola", unit: "piece", averageCost: "8.25", unitsPerBox: 5 },
  { id: "p1", name: "Acme Bag", unit: "piece", averageCost: "2.5", unitsPerBox: 1 },
];
jest.mock("@/lib/api/products", () => ({
  ...jest.requireActual("@/lib/api/products"),
  useProducts: () => ({ data: { data: PRODUCTS } }),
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
  useSuppliers: () => ({ data: [{ id: "s1", name: "Acme Supply" }] }),
  usePurchaseOrders: () => ({ data: { data: [] } }),
  usePurchaseOrder: () => ({ data: undefined }),
}));

async function openAndPick(name: string) {
  renderWithProviders(<ExpensesPage />);
  fireEvent.click((await screen.findAllByRole("button", { name: "New bill" }))[0]);
  const dialog = await screen.findByRole("dialog", { name: /New supplier bill/ });
  const [supplier] = within(dialog).getAllByRole("combobox");
  fireEvent.change(supplier, { target: { value: "s1" } });
  const [, due] = Array.from(dialog.querySelectorAll('input[type="date"]'));
  fireEvent.change(due, { target: { value: "2026-12-30" } });
  const product = within(dialog).getByPlaceholderText(/Search product/);
  fireEvent.focus(product);
  fireEvent.mouseDown(await screen.findByRole("option", { name: new RegExp(name) }));
  return dialog;
}

const submit = (dialog: HTMLElement) =>
  fireEvent.click(within(dialog).getByRole("button", { name: "Create bill" }));

beforeEach(() => jest.clearAllMocks());

describe("New supplier bill: case size (W-2135 PR-A)", () => {
  it("a boxed product sends packSize 5 and the case cost 41.25", async () => {
    const dialog = await openAndPick("Acme Cola");
    expect(within(dialog).getByLabelText("Pcs/case")).toHaveValue(5);
    expect(within(dialog).getByLabelText("Case Cost ($)")).toHaveValue(41.25);
    fireEvent.change(within(dialog).getAllByRole("spinbutton")[0], { target: { value: "8" } });
    submit(dialog);
    expect(mockCreateBill.mock.calls[0][0].items[0]).toMatchObject({
      qty: 8,
      unitCost: 41.25,
      packSize: 5,
    });
  });

  it("a one-per-box product sends no packSize and the piece cost", async () => {
    const dialog = await openAndPick("Acme Bag");
    expect(within(dialog).getByLabelText("Pcs/case")).toHaveValue(null);
    submit(dialog);
    const item = mockCreateBill.mock.calls[0][0].items[0];
    expect(item.unitCost).toBe(2.5);
    expect(item.packSize).toBeUndefined();
  });

  it("typing Pcs/case by hand sends it and keeps the typed cost", async () => {
    const dialog = await openAndPick("Acme Bag");
    fireEvent.change(within(dialog).getByLabelText("Pcs/case"), { target: { value: "6" } });
    fireEvent.change(within(dialog).getByLabelText("Case Cost ($)"), { target: { value: "15" } });
    submit(dialog);
    expect(mockCreateBill.mock.calls[0][0].items[0]).toMatchObject({ unitCost: 15, packSize: 6 });
  });
});
