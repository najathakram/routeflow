import * as React from "react";
import { screen, within, fireEvent, renderWithProviders } from "@/test-utils/render";
import VendorBillsPage from "./page";

/**
 * W-2989: one press on Create bill shows why nothing was saved: the first missing field (or the
 * "already recorded" notice) scrolls into view, takes focus and carries its words.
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

const scrolled = jest.fn();
beforeEach(() => {
  jest.clearAllMocks();
  mockCreateBill.mockReset();
  mockGet.mockResolvedValue({ data: {} });
  mockPost.mockResolvedValue({ data: { duplicate: null } });
  Element.prototype.scrollIntoView = function (this: Element) {
    scrolled(this);
  };
});

const fields = (dialog: HTMLElement) => {
  const [bill, due] = Array.from(dialog.querySelectorAll<HTMLInputElement>('input[type="date"]'));
  const [qty, , cost] = within(dialog).getAllByRole("spinbutton");
  return {
    supplier: within(dialog).getAllByRole("combobox")[0],
    bill,
    due,
    product: within(dialog).getByPlaceholderText(/Search product/),
    qty,
    cost,
  };
};

/** A correct one-line bill; a test then takes one thing away. */
async function filled() {
  renderWithProviders(<VendorBillsPage />);
  fireEvent.click((await screen.findAllByRole("button", { name: "New bill" }))[0]);
  const dialog = await screen.findByRole("dialog", { name: /New supplier bill/ });
  const f = fields(dialog);
  fireEvent.change(f.supplier, { target: { value: "s1" } });
  fireEvent.change(f.due, { target: { value: "2026-12-30" } });
  fireEvent.change(f.product, { target: { value: "Acme Widget" } });
  fireEvent.change(f.cost, { target: { value: "4" } });
  fireEvent.blur(f.product);
  return { dialog, f };
}
const press = (dialog: HTMLElement) =>
  fireEvent.click(within(dialog).getByRole("button", { name: "Create bill" }));

function expectShown(el: HTMLElement, words: string) {
  expect(el).toHaveFocus();
  expect(el).toHaveAttribute("aria-invalid", "true");
  expect(el).toHaveAccessibleDescription(words);
  expect(scrolled).toHaveBeenCalledWith(el);
  expect(screen.getByText(words)).toBeInTheDocument();
}

describe("New supplier bill: Create says why (W-2989)", () => {
  it.each([
    ["supplier", "", "Select a supplier."],
    ["bill", "", "Bill date is required."],
    ["due", "", "Due date is required."],
    ["product", "", "Description is required."],
    ["qty", "", "Quantity must be greater than 0."],
    ["cost", "", "Cost is required."],
  ] as const)("a missing %s gets the focus and its words", async (name, value, words) => {
    const { dialog, f } = await filled();
    fireEvent.change(f[name], { target: { value } });
    press(dialog);
    expect(mockCreateBill).not.toHaveBeenCalled();
    expectShown(f[name], words);
  });

  it("the first of several wins and typed text stays", async () => {
    const { dialog, f } = await filled();
    fireEvent.change(f.qty, { target: { value: "" } });
    fireEvent.change(f.due, { target: { value: "" } });
    press(dialog);
    expect(f.due).toHaveFocus();
    expect(f.cost).toHaveValue(4);
    expect(f.product).toHaveValue("Acme Widget");
  });

  it("a second press brings the field back", async () => {
    const { dialog, f } = await filled();
    fireEvent.change(f.qty, { target: { value: "" } });
    press(dialog);
    (f.cost as HTMLElement).focus();
    press(dialog);
    expect(f.qty).toHaveFocus();
  });

  it("the already-recorded notice scrolls into view and takes focus", async () => {
    mockCreateBill.mockImplementation((_b, o) =>
      o.onError({ response: { data: { code: "DUPLICATE_VENDOR_BILL", duplicate: DUPLICATE } } }),
    );
    const { dialog } = await filled();
    press(dialog);
    const notice = within(dialog).getByTestId("duplicate-banner");
    expect(notice).toHaveFocus();
    expect(scrolled).toHaveBeenCalledWith(notice);
    expect(notice).toHaveTextContent("Already recorded as BILL-2026-0042");
  });

  it("the check made on leaving the invoice number does not take the focus", async () => {
    mockPost.mockResolvedValue({ data: { duplicate: DUPLICATE } });
    const { dialog } = await filled();
    const number = within(dialog).getByLabelText(/Supplier.s invoice no/);
    fireEvent.change(number, { target: { value: "INV-1" } });
    fireEvent.blur(number);
    const notice = await within(dialog).findByTestId("duplicate-banner");
    expect(notice).not.toHaveFocus();
    expect(scrolled).not.toHaveBeenCalled();
  });

  it("a correct bill is sent with nothing marked or scrolled", async () => {
    const { dialog } = await filled();
    press(dialog);
    expect(mockCreateBill).toHaveBeenCalledTimes(1);
    expect(dialog.querySelector("[aria-invalid='true']")).toBeNull();
    expect(scrolled).not.toHaveBeenCalled();
  });
});
